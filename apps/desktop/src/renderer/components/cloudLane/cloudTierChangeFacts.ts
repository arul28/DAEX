import {
  cloudCatalogOf,
  type CloudAccountState,
  type CloudMachine,
} from "../../../shared/adeCloud";
import { androidFirstStartNeedMb } from "../../../shared/androidDisk";
import { BRAND } from "../../../shared/brand";
import { cloudMovedFilesGb, cloudMoveFit } from "../../../shared/cloudMoveFit";
import { cloudResizeRefusal } from "../../../shared/cloudMac";
import {
  CLOUD_KIND_LABELS,
  cloudSizeShortLabel,
  cloudTierFacts,
  cloudTierHoldsDisk,
  cloudTierKindOf,
  cloudTiers,
  isCloudTierId,
  type CloudTier,
  type CloudTierShape,
} from "../../../shared/cloudTiers";

/**
 * What a size change means for the lane's disk, in plain words, from data
 * only: the computer's disk and its last measure and the size's disk cap.
 * Since Pricing v2 no plan limits disk: each computer's disk is its own, up
 * to its size's cap. Nothing here knows a provider, an OS or a plan by name;
 * the catalog says what each size allows.
 */

/** The lane's computer as the change card needs it. */
export type TierChangeComputer = {
  /** Its disk now, in GB; null when ADE Cloud didn't say. */
  diskGb: number | null;
  /** What uses it, from the computer's own last measure; null before one. */
  usedGb: number | null;
  /** The part of that a move to the other kind copies (`cloudMovedFilesGb`); null when it was not measured lately. */
  movedGb?: number | null;
  /** Why its size can't change at all (a Mac), or null (`cloudResizeRefusal`). */
  refused?: string | null;
  /** Its kind and shape now, for keeping a grandfathered disk across caps (`cloudTierHoldsDisk`). */
  type?: CloudMachine["type"];
  cpu?: number | null;
  memoryGb?: number | null;
  /** Asleep or stopped: no turn runs on it, so there is no turn to stop. */
  resting?: boolean;
  /** A chat on DAEX Cloud borrowed it: that chat's ads lower the price of its own computer only. */
  cloudChatRunner?: boolean;
};

/** A cloud computer's disk and shape facts for the change card. */
export function tierChangeComputerOf(
  machine: Pick<CloudMachine, "type" | "resources" | "diskUsage" | "state" | "runnerChatInstanceIds"> & Partial<Pick<CloudMachine, "os" | "unsupported" | "lastActiveAtMs">>,
  now = Date.now(),
  options?: {
    /** A lane-owned runner whose borrowing lane runs on a DAEX Cloud computer: that lane's ads cover its own computer only. */
    laneOnCloud?: boolean;
  },
): TierChangeComputer {
  const resting = machine.state === "asleep" || machine.state === "stopped";
  return {
    diskGb: machine.resources?.diskGb ?? null,
    usedGb: machine.diskUsage?.totalGb ?? null,
    // Asleep, its disk doesn't change: the measure is as old as the time it ran after it.
    movedGb: cloudMovedFilesGb(machine.diskUsage, resting ? machine.lastActiveAtMs ?? now : now),
    refused: cloudResizeRefusal(machine),
    type: machine.type,
    cpu: machine.resources?.cpu ?? null,
    memoryGb: machine.resources?.memoryGb ?? null,
    resting,
    ...(machine.runnerChatInstanceIds?.length || options?.laneOnCloud ? { cloudChatRunner: true } : {}),
  };
}

const roundGb = (gb: number) => Math.max(0, Math.floor(gb * 10) / 10);

/** GB as people read them, never rounded down: a move that needs 20.4 GB doesn't fit 20. */
const gbUp = (gb: number) => Math.ceil(gb * 10) / 10;

/** A size in a sentence about its disk: "Medium", "Standard (16 GB memory)", so its memory never reads as disk. */
const sizeBesideDisk = (to: CloudTier) => (isCloudTierId(to.id) ? to.label : `${CLOUD_KIND_LABELS[to.type]} (${to.memoryGb} GB memory)`);

/**
 * Why the computer can't change to this size, or null when it can. A resize
 * keeps the disk, which never shrinks; a move to the other kind copies the
 * files, so only they must fit. The server refuses the same ones, before it
 * makes anything.
 */
export function tierChangeRefusal(input: { to: CloudTier; computer: TierChangeComputer | null; from: CloudTierShape | null }): string | null {
  const { to, computer, from } = input;
  if (computer?.refused) return computer.refused;
  const diskGb = computer?.diskGb ?? null;
  const name = sizeBesideDisk(to);
  const max = to.diskMaxGb;
  if (cloudTierKindOf(from?.type ?? computer?.type) === to.type) {
    if (cloudTierHoldsDisk(to, diskGb, from)) return null;
    return `${name} holds a disk of up to ${max} GB, and this computer's disk is ${diskGb} GB. A disk can't shrink, so pick a size that holds it.`;
  }
  const fit = cloudMoveFit({ diskGb, maxGb: max, movedGb: computer?.movedGb });
  if (fit.fits) return null;
  if (fit.neededGb == null) {
    return `${name} holds ${max} GB, this computer's disk is ${diskGb} GB, and ${BRAND.NAME} hasn't measured lately how much of it is used. Clear caches on this computer measures it.`;
  }
  return `This computer has ${gbUp(computer!.movedGb!)} GB of files to copy, so the move needs a ${gbUp(fit.neededGb)} GB disk, and ${name} holds ${max} GB. Pick a size that holds that, or clear caches first.`;
}

/** What a move leaves on the old computer, by the kind it moves to: only a Full one has Docker data (the server's `MOVE_LEAVES_SENTENCE`, `moveFit.ts`). */
const MOVE_LEAVES_SENTENCE: Readonly<Record<CloudTier["type"], string>> = {
  vm: "Files outside its home folder aren't copied.",
  default: "Docker images, containers and volumes, and files outside its home folder, aren't copied.",
};

/** What the lane could run and can't after a move to this kind; null when it loses nothing (`cloudKindRuns`). */
export function tierChangeCantRun(to: Pick<CloudTier, "type">): string | null {
  return to.type === "default" ? `Docker, Android and Windows VMs don't run on a ${CLOUD_KIND_LABELS.default} computer.` : null;
}

/** What a move does that nothing undoes, for the card and the question before it starts. */
export function tierChangeMoveLoses(to: Pick<CloudTier, "type">): string {
  return `This computer is deleted once its files are on the new one. Running chats and terminals stop. ${MOVE_LEAVES_SENTENCE[to.type]}`;
}

/** What a change keeps and how long it takes, as the person reads it. A move makes a new computer and copies this one's files: a lane, or a Scout. */
export function tierChangeWaitText(move: boolean): string {
  return move
    ? "The files in its home folder and your saved chats come along. It takes about 5 to 10 minutes."
    : "About 2 minutes: the computer restarts at the new size. Your files and chats stay.";
}

/**
 * One line on the disk at the new size: a size change keeps the disk as it is
 * ("Disk stays 4 GB; Medium lets the disk grow to 20 GB."); a move gets a new computer.
 */
export function tierChangeDiskLine(input: { to: CloudTier; move: boolean; currentGb: number | null }): string | null {
  const { to, move, currentGb } = input;
  const max = to.diskMaxGb;
  const name = sizeBesideDisk(to);
  if (move) return max != null ? `The new computer's disk can grow to ${max} GB at ${name}.` : null;
  if (currentGb == null) return max != null ? `The disk keeps its size; ${name} lets the disk grow to ${max} GB.` : null;
  if (max != null && max > currentGb) return `Disk stays ${currentGb} GB; ${name} lets the disk grow to ${max} GB.`;
  return `Disk stays ${currentGb} GB.`;
}

/**
 * The disk sizes a resize can grow to in the same restart: whole steps above
 * the disk now, up to the size's cap. Empty when the size holds no more.
 */
export function tierChangeDiskChoices(input: {
  account: CloudAccountState | null;
  to: CloudTier;
  currentGb: number | null;
}): { choices: number[]; why: string | null } {
  const { account, to, currentGb } = input;
  if (currentGb == null) return { choices: [], why: null };
  const catalog = cloudCatalogOf(account);
  const step = catalog.diskStepGb > 0 ? catalog.diskStepGb : 4;
  // An older server sends no maximum: nothing to offer (the steps would never end).
  const capGb = to.diskMaxGb;
  if (capGb == null || capGb <= currentGb) return { choices: [], why: null };
  const choices: number[] = [];
  for (let gb = currentGb + step; gb <= capGb; gb += step) choices.push(gb);
  return { choices, why: null };
}

/**
 * Before a change to a size that runs Android: whether the lane's computer
 * will have the room an Android device needs on its first start (about
 * 7.2 GB free, `androidDisk.ts`), and if not, which size gives it. Null for a size that doesn't run Android.
 */
export function tierChangeAndroidNote(input: {
  account: CloudAccountState | null;
  to: CloudTier;
  computer: TierChangeComputer;
}): { fits: boolean; sentence: string } | null {
  const { account, to, computer } = input;
  if (!cloudTierFacts(to).full) return null;
  const needGb = androidFirstStartNeedMb() / 1024;
  const need = `${roundGb(needGb)} GB`;
  const currentGb = computer.diskGb;
  // The lane's files come along; before a first measure, the whole disk counts.
  const usedGb = computer.usedGb ?? currentGb;
  if (usedGb == null || currentGb == null) {
    return { fits: true, sentence: `Android needs about ${need} free on the disk for its first start.` };
  }
  const maxDiskGb = to.diskMaxGb ?? Number.POSITIVE_INFINITY;
  const freeGb = maxDiskGb - usedGb;
  if (!Number.isFinite(freeGb) || freeGb >= needGb) {
    return {
      fits: true,
      sentence: Number.isFinite(freeGb)
        ? `Android needs about ${need} free for its first start; this lane's computer can have about ${roundGb(freeGb)} GB free.`
        : `Android needs about ${need} free on the disk for its first start.`,
    };
  }
  const needDiskGb = usedGb + needGb;
  const ways: string[] = [];
  // A bigger size first, when this one's disk can't hold it at all.
  if (to.diskMaxGb != null && to.diskMaxGb < needDiskGb) {
    const bigger = cloudTiers(cloudCatalogOf(account)).find((tier) => cloudTierFacts(tier).full && (tier.diskMaxGb ?? 0) >= needDiskGb);
    if (bigger) ways.push(`pick ${cloudSizeShortLabel(bigger)}`);
  }
  const way = ways.length ? ` To run Android, ${ways.join(", or ")}.` : " To run Android, free up space on it first.";
  return {
    fits: false,
    sentence: `Android needs about ${need} free for its first start, and this lane's computer could have only about ${roundGb(Math.max(0, freeGb))} GB free.${way}`,
  };
}

/**
 * What a disk-only grow does: the size change's job saves the chats, grows the
 * disk and starts the computer (a sleeping one too: the person's click wakes it).
 * The iPhone says the same (`cloudDiskGrowBody`, `CloudMachineFacts.swift`).
 */
export function tierChangeDiskOnlyWait(resting: boolean): string {
  return resting
    ? "It starts and uses credits while it is on. A disk can't shrink later."
    : "It restarts and is back in a few minutes. Chats continue after; terminal commands stop. A disk can't shrink later.";
}

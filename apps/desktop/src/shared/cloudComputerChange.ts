/**
 * What a DAEX Cloud computer goes through on purpose while its chats can't be
 * reached: a disk grow, a new size, a move, or a new image. The chat takes its
 * words from here, so it never calls the computer asleep, says how many
 * seconds it takes, or asks for a message when it goes on by itself.
 * Pure: no React, no store.
 */

import type { AgentChatEventEnvelope } from "./types/chat";
import { CLOUD_DISK_GROW_CARD_VARIANT } from "./cloudDiskGrowCard";
import type { CloudMachineState } from "./adeCloud";
import { cloudLaneJobGrowsDiskOnly, type CloudLaneJobSnapshot } from "./cloudLaneLife";

/** Longer than this and the surfaces say so: a grow, a new size and an update end well within it. */
const CHANGE_LATE_MS = 10 * 60_000;
/** A "growing" card nobody closed in this long says nothing about the computer now. */
export const GROW_CARD_MAX_MS = 60 * 60_000;

/**
 * Why the account's list reads `updating`: a new image (`update`), or a
 * restart for a size or disk change, which the server records as nothing more
 * than the provider's own status.
 */
export type CloudComputerRestart = "update" | "size_change";

export function cloudComputerRestartOf(
  machine: { status?: string | null; update?: { state?: string | null } | null } | null | undefined,
): CloudComputerRestart | null {
  if (machine?.update?.state === "updating") return "update";
  return machine?.status === "updating" ? "size_change" : null;
}

/** `restart`: a size or disk change asked for elsewhere, so which one is not known here. */
export type CloudComputerChangeKind = "grow" | "size" | "move" | "update" | "restart";

export type CloudComputerChange = {
  kind: CloudComputerChangeKind;
  /**
   * The turn it cut goes on by itself. A disk grow's restart always continues
   * what it stopped; after the others that computer's own setting decides.
   */
  continues: boolean;
  late: boolean;
  /** When it turns late, so one timer is enough. Null once it is. */
  lateAtMs: number | null;
};

/** When the chat's own "growing the disk" card went up, while that card is still open; null for none. */
export function openDiskGrowCardAt(events: readonly AgentChatEventEnvelope[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const { event, timestamp } = events[index]!;
    if (event.type !== "ade_card" || event.variant !== CLOUD_DISK_GROW_CARD_VARIANT) continue;
    const at = Date.parse(timestamp);
    return event.state === "live" && Number.isFinite(at) ? at : null;
  }
  return null;
}

export function cloudComputerChange(input: {
  /** `openDiskGrowCardAt` of the chat. */
  growCardAtMs: number | null;
  /** The lane's size change or move. */
  job: CloudLaneJobSnapshot | null;
  /** The account's list says it restarts, since when this window saw it. */
  restart: { why: CloudComputerRestart; sinceMs: number } | null;
  /** The computer as the account's list reads it; null when it isn't listed. */
  state: CloudMachineState | null;
  nowMs: number;
}): CloudComputerChange | null {
  const { job, restart, nowMs } = input;
  const change = (kind: CloudComputerChangeKind, sinceMs: number): CloudComputerChange => {
    const lateAtMs = (Number.isFinite(sinceMs) ? sinceMs : nowMs) + CHANGE_LATE_MS;
    const late = nowMs >= lateAtMs;
    return { kind, continues: kind === "grow", late, lateAtMs: late ? null : lateAtMs };
  };
  if (job?.phase === "running") {
    return change(job.kind === "move" ? "move" : cloudLaneJobGrowsDiskOnly(job) ? "grow" : "size", Date.parse(job.startedAt));
  }
  const atRest = input.state === "asleep" || input.state === "stopped" || input.state === "deleting";
  if (input.growCardAtMs != null && nowMs - input.growCardAtMs < GROW_CARD_MAX_MS && !atRest) return change("grow", input.growCardAtMs);
  return restart ? change(restart.why === "update" ? "update" : "restart", restart.sinceMs) : null;
}

/** The change on the chat's working line, while messages wait for the computer. */
export const CLOUD_COMPUTER_CHANGE_LABEL: Record<CloudComputerChangeKind, string> = {
  grow: "Growing the disk…",
  size: "Changing the computer's size…",
  move: "Moving to the new computer…",
  update: "Updating and waking the computer…",
  restart: "Restarting the computer…",
};

const CHANGE_WORDS: Record<CloudComputerChangeKind, { doing: string; back: string; late: string }> = {
  grow: { doing: "Growing the disk.", back: "The computer is usually back in a few minutes.", late: "Growing the disk is taking longer than usual." },
  size: { doing: "Changing this computer's size.", back: "It is usually back in a few minutes.", late: "The size change is taking longer than usual." },
  move: { doing: "Moving this chat to a new computer.", back: "This usually takes a few minutes.", late: "The move is taking longer than usual." },
  update: { doing: "Updating this computer.", back: "It is usually back in a few minutes.", late: "The update is taking longer than usual." },
  restart: { doing: "This computer is restarting for a size or disk change.", back: "It is usually back in a few minutes.", late: "This computer's restart is taking longer than usual." },
};

/** The change in one or two sentences, and shorter for a narrow box. `turnCut`: the chat's last turn has no end. */
export function cloudComputerChangeText(change: CloudComputerChange, turnCut: boolean): { long: string; short: string } {
  const words = CHANGE_WORDS[change.kind];
  const goesOn = turnCut && change.continues;
  if (change.late) {
    return {
      long: `${words.late} ${goesOn ? "This chat continues by itself when the computer is back." : "You can send a message now: it waits for the computer."}`,
      short: words.late,
    };
  }
  return goesOn
    ? { long: `${words.doing} This chat continues by itself, usually in a few minutes.`, short: `${words.doing} This chat continues by itself.` }
    : { long: `${words.doing} ${words.back}`, short: words.doing };
}

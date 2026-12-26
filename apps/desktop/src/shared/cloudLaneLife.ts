/**
 * The life of an ADE Cloud lane's computer after its launch: delete the lane
 * (and its computer), keep the lane on a fresh computer, a lane without a
 * computer, and a tier change or move that shows its steps like a launch.
 *
 * All of it is account-level: it acts on a computer of the account by its
 * ADE Cloud id, through this app's main process (`IPC.cloudLaneLifeCall`),
 * never through a project pin. A tier change runs in the main process so it
 * goes on with every window closed.
 */

import type { CloudMacPhase } from "./cloudMac";
import type { AdeCardPayload } from "./adeCard";
import { cloudSizeFields, cloudSizeOfFields, isCloudTierId, type CloudOwnSizeId, type CloudSizeId, type CloudTierId } from "./cloudTiers";
import type { CloudLaneWithoutComputer } from "./cloudLaneLaunch";
import type { ChatLaunchStageStatus } from "./types/chatLaunch";
import type { OpenProjectBinding } from "./types/core";
import { BRAND } from "./brand";
import { pluralCount } from "./formatting";
import { SAVED_STASHES_LINE_ID, type CloudDeletedLane } from "../../../account-directory/src/cloud/contract";

export type { CloudLaneWithoutComputer };

/**
 * What a line of the work check is: the lane, the project's main folder, a
 * branch no lane uses, a lane's staged version that its files no longer hold,
 * or the project's stashes.
 */
export type CloudWorkKind = "lane" | "main" | "branch" | "staged" | "stash";

/** One lane on a computer as its work check read it (`ade cloud push-work --check`). */
export type CloudLaneWorkLane = {
  /** Unset from an older computer: `cloudWorkKind` then goes by the id. */
  kind?: CloudWorkKind;
  /** The project it is in, when the computer has more than one. */
  projectName?: string;
  laneId: string;
  laneName: string;
  branchRef: string;
  primary: boolean;
  dirty: boolean;
  ahead: number;
  /** Files changed and not committed, when the check or the lane's backup counted them. */
  files?: number;
  state: "clean" | "pushed" | "failed" | "unpushed";
  /** Why GitHub stopped a failed lane (`github_refused`, `github_unreachable`), from the computer's own check. */
  reason?: string | null;
};

const WORK_KINDS: ReadonlySet<string> = new Set<CloudWorkKind>(["lane", "main", "branch", "staged", "stash"]);
const WORK_STATES: ReadonlySet<string> = new Set<CloudLaneWorkLane["state"]>(["clean", "pushed", "failed", "unpushed"]);

/** The lanes of a computer's answer (`readPushWorkTally`), each field as this app knows it. */
export function cloudWorkLanesOf(lanes: ReadonlyArray<Omit<CloudLaneWorkLane, "kind" | "dirty" | "ahead" | "state"> & { kind?: string; dirty: boolean | null; ahead: number | null; state: string }>): CloudLaneWorkLane[] {
  return lanes.map(({ kind, projectName, files, laneId, laneName, branchRef, primary, dirty, ahead, state, reason }) => ({
    laneId, laneName, branchRef, primary, reason,
    ...(kind && WORK_KINDS.has(kind) ? { kind: kind as CloudWorkKind } : {}),
    ...(projectName ? { projectName } : {}),
    ...(files ? { files } : {}),
    dirty: dirty === true,
    ahead: ahead ?? 0,
    state: WORK_STATES.has(state) ? state as CloudLaneWorkLane["state"] : "unpushed",
  }));
}

export function cloudWorkKind(lane: Pick<CloudLaneWorkLane, "kind" | "laneId" | "primary">): CloudWorkKind {
  if (lane.kind) return lane.kind;
  if (lane.primary) return "main";
  if (lane.laneId.startsWith("staged:")) return "staged";
  if (lane.laneId === "stashes" || lane.laneId === SAVED_STASHES_LINE_ID || lane.laneId.startsWith("branch:stash-")) return "stash";
  return lane.laneId.startsWith("branch:") ? "branch" : "lane";
}

/** A work lane's name for people: the primary lane is the "main folder". */
export function cloudWorkLaneName(lane: Pick<CloudLaneWorkLane, "laneName" | "branchRef" | "primary">): string {
  if (lane.primary) return "main folder";
  return lane.laneName || lane.branchRef;
}

function cloudWorkPlace(lane: CloudLaneWorkLane): string {
  const name = lane.laneName || lane.branchRef;
  switch (cloudWorkKind(lane)) {
    case "main": return "in the main folder";
    case "branch": return `on the branch ${lane.branchRef || name}, which no lane uses`;
    case "staged": return `in the staged version of ${name.replace(/ \(staged version\)$/, "")}`;
    default: return name ? `in the lane ${name}` : "in the lane";
  }
}

/** What a line of the check holds and where, as one phrase: "3 changed files in the main folder". */
export function cloudWorkLine(lane: CloudLaneWorkLane): string {
  const project = lane.projectName ? ` (${lane.projectName})` : "";
  // One line for all stashes says "2 stashes, only on this computer"; a saved one has its own message.
  if (cloudWorkKind(lane) === "stash") return `${/^\d+ stash(?:es)?(?=,|$)/.exec(lane.laneName)?.[0] ?? `the stash ${lane.laneName}`}${project}`;
  const held = [
    ...(lane.dirty ? [lane.files ? pluralCount(lane.files, "changed file") : "changed files"] : []),
    ...(lane.ahead > 0 ? [pluralCount(lane.ahead, "commit")] : []),
  ].join(" and ");
  if (!held) return `work ${BRAND.NAME} couldn't read ${cloudWorkPlace(lane)}${project}`;
  const unsure = lane.reason === "github_unreachable" && !lane.dirty ? ` that ${BRAND.NAME} couldn't look for on GitHub` : "";
  return `${held}${unsure} ${cloudWorkPlace(lane)}${project}`;
}

/**
 * Whether a computer holds work that isn't on GitHub. `unpushed` is null when
 * the check couldn't run (an older computer, no answer): the caller then warns
 * as if there were.
 */
export type CloudLaneWorkState = {
  unpushed: boolean | null;
  /** The lanes with work only on the computer (uncommitted changes or unpushed commits). */
  unpushedLanes: CloudLaneWorkLane[];
  /** Why the check couldn't run, or null. */
  message: string | null;
  /**
   * How it was read: on the computer (`computer`, which wakes an asleep one),
   * or from the lane backups of an asleep computer saved at rest (`backups`,
   * no wake). Unset when the check couldn't run.
   */
  checkedBy?: "computer" | "backups";
  /**
   * With `backups`: the rest those backups are from (`backups.restedAt`). The
   * delete sends it back (`onlyIfRestedAt`), so a start since, from any
   * device, which may have made work this check never saw, refuses it.
   */
  restedAt?: number;
  /**
   * A DAEX Cloud Mac that isn't on: nothing was read on it, and nothing on it
   * can be pushed without starting it, so no push is offered. What the
   * account saved of its lanes still shows.
   */
  macAtRest?: true;
  /**
   * A resting Linux computer whose backups were not saved at rest: DAEX did
   * not wake it to check for unpushed work; the caller may offer an explicit
   * "Wake & check" button (`workState({ instanceId, wake: true })`).
   */
  canWakeToCheck?: true;
};

/** Why the work isn't checked when the account's read of the computer failed: the check could start it. */
export const CLOUD_WORK_UNREAD_MESSAGE = `${BRAND.NAME} couldn't read this computer from your account, so it didn't check its work.`;

/** Why a stopped Mac's work isn't checked: the check would start it (`cloudRestingWorkState`). */
export const CLOUD_MAC_AT_REST_WORK_MESSAGE = `${BRAND.NAME} can't check a stopped Mac for work that isn't on GitHub without starting it.`;

/** Why a sleeping Linux computer without saved resting backups isn't auto-woken to check work. */
export const CLOUD_LINUX_AT_REST_WORK_MESSAGE = `${BRAND.NAME} can't check a sleeping computer for work that isn't on GitHub without waking it.`;

/** One lane's backup, as the work check reads it (`CloudLaneBackup`). */
type CloudLaneBackupFacts = {
  laneId: string;
  laneName?: string | null;
  branchRef?: string | null;
  commits: number;
  files: number;
  savedAt: number;
};

/**
 * The lanes a computer's backups say have work off GitHub: the newest backup
 * of each lane, with commits or changed files. A backup the computer restored
 * from another one is its lane's too (the list includes those).
 */
export function cloudWorkLanesFromBackups(backups: readonly CloudLaneBackupFacts[]): CloudLaneWorkLane[] {
  const newest = new Map<string, CloudLaneBackupFacts>();
  for (const backup of backups) {
    const seen = newest.get(backup.laneId);
    if (!seen || backup.savedAt > seen.savedAt) newest.set(backup.laneId, backup);
  }
  return Array.from(newest.values())
    .filter((backup) => backup.commits > 0 || backup.files > 0)
    .map((backup) => ({
      laneId: backup.laneId,
      laneName: backup.laneName ?? "",
      branchRef: backup.branchRef ?? "",
      primary: false,
      dirty: backup.files > 0,
      ahead: backup.commits,
      files: backup.files,
      state: "unpushed" as const,
    }));
}

/**
 * The work check of a computer at rest, with no wake, or null when only the
 * computer itself can say (the caller asks it, which wakes it):
 * - rested with every lane saved (`backups.saved`; any start clears it): its
 *   lane backups say what isn't on GitHub, exactly;
 * - a DAEX Cloud Mac that isn't on: unknown (`CLOUD_MAC_AT_REST_WORK_MESSAGE`).
 *   A start for the check would make a Mac session that can't run the check
 *   until it is ready, minutes later, so it never starts for it.
 * `readBackups` reads the account's backups of the computer's machine key;
 * a read that fails leaves the saved case to the computer (a Mac: unknown).
 */
export async function cloudRestingWorkState(
  instance: { status: string; os?: string | null; backups?: { saved: boolean; restedAt?: number | null } | null } | null,
  machineKey: string | null,
  readBackups: ((machineKey: string) => Promise<readonly CloudLaneBackupFacts[]>) | null,
  onReadFailed?: (error: unknown) => void,
): Promise<CloudLaneWorkState | null> {
  if (!instance || instance.status === "running") return null;
  if (instance.backups?.saved === true && machineKey && readBackups) {
    try {
      const unpushedLanes = cloudWorkLanesFromBackups(await readBackups(machineKey));
      const restedAt = instance.backups.restedAt;
      return {
        unpushed: unpushedLanes.length > 0,
        unpushedLanes,
        message: null,
        checkedBy: "backups",
        ...(typeof restedAt === "number" ? { restedAt } : {}),
        ...(instance.os === "mac" ? { macAtRest: true as const } : {}),
      };
    } catch (error) {
      onReadFailed?.(error);
    }
  }
  if (instance.os === "mac") return { unpushed: null, unpushedLanes: [], message: CLOUD_MAC_AT_REST_WORK_MESSAGE, macAtRest: true };
  return { unpushed: null, unpushedLanes: [], message: CLOUD_LINUX_AT_REST_WORK_MESSAGE, canWakeToCheck: true };
}

/** Said when `CloudLaneDeleteOptions.onlyBefore` passed on the way to the delete (the device slept). */
export const CLOUD_LANE_CHECK_TOO_OLD = `The check of this computer is too old to delete it now, so ${BRAND.NAME} kept it. Try again.`;

/** What a person picked when they deleted a cloud lane. */
export type CloudLaneDeleteOptions = {
  /** Keep its saved chats on ADE Cloud. Off: they go with the lane. */
  keepChats?: boolean;
  /**
   * Delete only these saved chats of the computer, by chat id: the ones a
   * move carried to another machine. The rest stay readable from ADE Cloud.
   */
  onlyChats?: readonly string[];
  /**
   * "Delete anyway" on a computer the idle cleanup kept: only the computer
   * goes, and the lane and its saved chats stay (a lane without a computer).
   * Nothing is checked, saved or pushed first.
   */
  keepLane?: boolean;
  /**
   * The rest the work check read the lane's work from (`CloudLaneWorkState.restedAt`):
   * the computer goes only while it still rests from it, else nothing is deleted
   * and the answer says to check again.
   */
  onlyIfRestedAt?: number;
  /**
   * Epoch ms on this device: a move's check of the computer holds until then
   * (the computer refuses new work that long). Later, nothing is deleted.
   */
  onlyBefore?: number;
  /**
   * The person said to delete the lane with no new copy of its work, or its work is on another machine already. Without
   * it, DAEX Cloud saves the work first, for the 30-day undo in Recently deleted (up to a few minutes). When not all of
   * it can be saved nothing is deleted, and the answer says so (`notSaved`).
   */
  withoutCopy?: boolean;
};

export type CloudLaneDeleteResult = {
  ok: boolean;
  /** One plain line: what happened, or why not. */
  message: string;
  /** From the work check before the delete, when it ran; null when it was skipped or couldn't run. */
  unpushed: boolean | null;
  unpushedLanes: CloudLaneWorkLane[];
  /** Whether its saved chats are still on ADE Cloud: asked to keep them, or their delete failed. */
  chatsKept: boolean;
  /** Refused for now only (a Mac still saving its drive, `CloudMachineActionResult.retryLater`): a notice to wait. */
  retryLater?: boolean;
  /** Nothing was deleted, because the lane's work couldn't be saved (`message` says why). */
  notSaved?: boolean;
};

export type CloudLaneFreeResult = {
  ok: boolean;
  message: string;
  /** The lane, now without a computer. Null when it failed. */
  lane: CloudLaneWithoutComputer | null;
};

/** When a tier change starts: once the agent is idle, or now (the running turn stops). */
export type CloudLaneTierTiming = "idle" | "now";

/**
 * `resize`: the same kind of computer, a new size in place (it restarts).
 * `move`: to the other kind (standard ↔ full): a new computer gets the files.
 */
export type CloudLaneJobKind = "resize" | "move";

/**
 * The steps of a tier change. A resize runs save, resize, start, connect; a
 * move runs save, computer, copy, start, remove, connect: the old computer
 * goes once ADE on the new one has the lane, and Connect is last because the
 * lane says Online only when it passes.
 */
export type CloudLaneJobStageId = "save" | "resize" | "computer" | "copy" | "start" | "connect" | "remove";

export const CLOUD_LANE_JOB_STAGE_LABELS: Record<CloudLaneJobStageId, string> = {
  save: "Save work",
  resize: "Change size",
  computer: "Make computer",
  copy: "Copy lane",
  start: `Start ${BRAND.NAME}`,
  connect: "Connect",
  remove: "Remove old computer",
};

export function cloudLaneJobStageIds(kind: CloudLaneJobKind): CloudLaneJobStageId[] {
  switch (kind) {
    case "resize":
      return ["save", "resize", "start", "connect"];
    case "move":
      return ["save", "computer", "copy", "start", "remove", "connect"];
  }
}

export type CloudLaneJobStage = {
  id: CloudLaneJobStageId;
  status: ChatLaunchStageStatus;
  detail: string | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
};

/** The save step's detail when it couldn't write the chats' saved copy (a stuck brain): the job goes on. */
export const CLOUD_LANE_SAVE_WARNING_DETAIL = "The chats' saved copy may be a few minutes old";

/**
 * `waiting`: for the agent to be idle. `running`: the steps. `online`: ADE on
 * the computer answers (the lane says Online only now). `failed`: a step
 * failed; Retry runs it again. `cancelled`: stopped before the size changed.
 */
export type CloudLaneJobPhase = "waiting" | "running" | "online" | "failed" | "cancelled";

export type CloudLaneJobSnapshot = {
  jobId: string;
  kind: CloudLaneJobKind;
  timing: CloudLaneTierTiming;
  /** The computer the lane is on now: the new one once a move made it. */
  instanceId: string;
  /** The computer the job started on. */
  fromInstanceId: string;
  /** The ADE machine key of `instanceId`, once known. */
  machineKey: string | null;
  laneId: string | null;
  /** The lane's name: the computer keeps (or a moved one gets) this name. */
  laneName: string;
  projectOrigin: string | null;
  /** The size it had: its tier, or null with its own id in `fromShapeId` when it has none. */
  fromSizeId: CloudTierId | null;
  fromShapeId?: CloudOwnSizeId | null;
  /** The size it gets: its tier, or the nearest one beside its own id in `toShapeId`. Read them with `cloudLaneJobSizes`. */
  toSizeId: CloudTierId;
  toShapeId?: CloudOwnSizeId | null;
  /**
   * A move that failed after the old computer was gone: the new one has the
   * lane's files and stays (`CloudMoveRecord.sourceDeleted`). `machineKey` is
   * how the person opens it; null while it never came online.
   */
  keptTarget?: { instanceId: string; machineKey: string | null } | null;
  /** A move that stopped, while the server still undoes it (`cloudMoveStillUndoing`): it runs, and can't be cancelled. */
  undoing?: boolean;
  phase: CloudLaneJobPhase;
  stages: CloudLaneJobStage[];
  error: string | null;
  /** The agent's chat whose request card the person confirmed, or null. */
  requestedByChat: string | null;
  /** That request card's id, so the card matches this job and no later one. Absent on older records. */
  requestId?: string | null;
  /** True once a tier-request job is online while the asking chat is still being told to resume. */
  requestResumePending?: boolean;
  /**
   * A resize that also grows the disk: the disk's new size in GB. Null (or
   * absent, from an older record) keeps the disk as it is.
   */
  diskGb?: number | null;
  startedAt: string;
  updatedAt: string;
  endedAt: string | null;
  /**
   * The person closed the job's card (a failure read, a finish seen). It
   * leaves every view; nothing about the computer changes. Absent on older records.
   */
  dismissedAt?: string | null;
};

/** The sizes a job changes between, as the app names one; `from` is null when it isn't known. */
export function cloudLaneJobSizes(job: Pick<CloudLaneJobSnapshot, "fromSizeId" | "fromShapeId" | "toSizeId" | "toShapeId">): { from: CloudSizeId | null; to: CloudSizeId } {
  return {
    from: cloudSizeOfFields({ sizeId: job.fromSizeId, shapeId: job.fromShapeId }),
    to: cloudSizeOfFields({ sizeId: job.toSizeId, shapeId: job.toShapeId }) ?? job.toSizeId,
  };
}

/** Those sizes as a job's record holds them, so an app that knows only tiers still reads one. */
export function cloudLaneJobSizeFields(from: CloudSizeId | null, to: CloudSizeId): Pick<CloudLaneJobSnapshot, "fromSizeId" | "fromShapeId" | "toSizeId" | "toShapeId"> {
  const target = cloudSizeFields(to);
  return {
    fromSizeId: isCloudTierId(from) ? from : null,
    ...(from && !isCloudTierId(from) ? { fromShapeId: from } : {}),
    toSizeId: target.sizeId,
    ...(target.shapeId ? { toShapeId: target.shapeId } : {}),
  };
}

/** The job still waits for the agent or runs its steps. */
export function cloudLaneJobIsLive(job: Pick<CloudLaneJobSnapshot, "phase">): boolean {
  return job.phase === "waiting" || job.phase === "running";
}

/**
 * A move reads `failed` or `cancelled` as soon as it stops, and its undo runs
 * after that (seconds, or minutes when a computer doesn't answer). Only the
 * undo's end says which computer the lane is on (`sourceDeleted`,
 * `keptTarget`), so until then the move still runs: a card closed, a chat told
 * or another change started now would come too early. An older server names no
 * step, so its `failed` or `cancelled` is the end.
 */
export function cloudMoveStillUndoing(record: { state: string; step?: string }): boolean {
  return (record.state === "failed" || record.state === "cancelled") && record.step === "undo";
}

/** What the card says meanwhile. */
export const CLOUD_MOVE_UNDOING_DETAIL = `The move stopped. ${BRAND.NAME} is cleaning up…`;

/** The server no longer knows a move an app followed (404): nothing says how it ended, so the card stops there. */
export const CLOUD_MOVE_LOST_MESSAGE = `${BRAND.CLOUD_NAME} lost track of the move. Check the computer's card.`;

/** One change of a computer at a time: a second one (a confirm, a Retry) is refused with this. */
export const CLOUD_LANE_CHANGE_RUNNING_MESSAGE = "A change is already running for this lane.";

/**
 * A send to the lane's chats goes to the account's queue now, which holds it
 * until the change is done: a move from its making on (once it no longer
 * waits for the agent; the server's `HOLDING_STEPS` in
 * `account-directory/src/cloud/moves.ts`), a size change once its resize was
 * asked (before that its ADE still answers, and the restart would cut the
 * turn the message started).
 */
export function cloudLaneJobHoldsSends(job: CloudLaneJobSnapshot): boolean {
  if (job.phase !== "running") return false;
  if (job.kind === "move") return true;
  return job.stages.some((stage) => stage.id === "resize" && (stage.status === "done" || stage.status === "warning" || stage.status === "skipped"));
}

/** The calls `IPC.cloudLaneLifeCall` answers. */
export type CloudLaneLifeMethod =
  | "workState"
  | "deleteLane"
  | "freeLane"
  | "lanesWithoutComputer"
  | "forgetLaneWithoutComputer"
  | "archiveLane"
  | "deletedLanes"
  | "restoreDeletedLane"
  | "removeDeletedLane"
  | "changeTier"
  | "listJobs"
  | "retryJob"
  | "promoteJobNow"
  | "cancelJob"
  | "dismissJob";

export type CloudLaneLifeCallRequest<M extends CloudLaneLifeMethod = CloudLaneLifeMethod> = { method: M; args?: unknown };

/**
 * The server's answer to archiving a cloud lane with nothing awake. `awake`: its computer runs, so the lane is
 * archived there (`lanes.archive`). `unsupported`: an older server, which has no archive of its own.
 */
export type CloudLaneArchiveAnswer = "ok" | "awake" | "unsupported";

/** What each `IPC.cloudLaneLifeCall` method answers. */
export type CloudLaneLifeResults = {
  workState: CloudLaneWorkState;
  deleteLane: CloudLaneDeleteResult;
  freeLane: CloudLaneFreeResult;
  lanesWithoutComputer: CloudLaneWithoutComputer[];
  forgetLaneWithoutComputer: { forgotten: boolean };
  archiveLane: { answer: CloudLaneArchiveAnswer };
  /** Null from an older server, which keeps no copy of a deleted lane's work. */
  deletedLanes: CloudDeletedLane[] | null;
  restoreDeletedLane: { ok: true };
  removeDeletedLane: { ok: true };
  changeTier: CloudLaneJobSnapshot;
  listJobs: CloudLaneJobSnapshot[];
  retryJob: CloudLaneJobSnapshot | null;
  promoteJobNow: CloudLaneJobSnapshot | null;
  cancelJob: CloudLaneJobSnapshot | null;
  dismissJob: CloudLaneJobSnapshot | null;
};

export type CloudLaneChangeTierArgs = {
  instanceId: string;
  /** The new size: a tier, or a size's own id. An older app sends tiers only. */
  sizeId: CloudSizeId;
  timing: CloudLaneTierTiming;
  /**
   * A resize only: grow the disk to this many GB in the same step. A size
   * change never shrinks the disk, and keeps it as it is without this.
   */
  diskGb?: number | null;
  /** The request card the person confirmed, if any (`CloudTierRequest.requestId`). */
  requestId?: string | null;
  requestedByChat?: string | null;
  /**
   * That chat's runtime pin: the layer that runs the change tells the chat's
   * own machine how it ended (`cloud.tier_request_answer` with its outcome).
   */
  requestedByChatPin?: OpenProjectBinding | null;
};

// ---------------------------------------------------------------------------
// A delete or free the person said yes to, in the agent's chat
// ---------------------------------------------------------------------------

/**
 * One card in the agent's chat for a lane delete, a free or a saved copy's
 * delete the person approved on its card: "Deleting Stall Repro…", then its
 * outcome. The verb's result also goes to the command that asked. The
 * generic `ade_card` draws it (`KNOWN_ADE_CARD_VARIANTS`): live while it
 * runs, one quiet line when done, amber with the reason when it failed.
 */
export const CLOUD_LANE_ACTION_CARD_VARIANT = "cloud_lane_action";

export function buildCloudLaneActionCard(input: {
  cardId: string;
  state: "live" | "terminal";
  title: string;
  /** The outcome's sentence; null while it runs. */
  detail?: string | null;
  failed?: boolean;
}): AdeCardPayload {
  const detail = input.detail?.trim() || null;
  return {
    cardId: input.cardId,
    variant: CLOUD_LANE_ACTION_CARD_VARIANT,
    state: input.state,
    title: input.title,
    // A failure's reason is its amber row; a subtitle too would say it twice.
    subtitle: input.failed ? null : detail,
    rows: detail ? [{ key: "cloud_lane_action_outcome", icon: input.failed ? "fail" : input.state === "live" ? "running" : "pass", text: detail, tone: input.failed ? "warning" : "neutral" }] : [],
    fallbackText: detail ? `${input.title}. ${detail}` : input.title,
  };
}

// ---------------------------------------------------------------------------
// A new computer waits for the person to approve it joining the account
// ---------------------------------------------------------------------------

/** How long a new computer waits for the person's approval: as long as the account keeps a sign-in code (DEVICE_CODE_TTL_SECONDS). */
export const CLOUD_JOIN_APPROVAL_WAIT_MS = 10 * 60_000;

/** "10 minutes": the wait in the card, its text and the error when nobody approved. */
export function cloudJoinApprovalWaitText(): string {
  const minutes = Math.round(CLOUD_JOIN_APPROVAL_WAIT_MS / 60_000);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** A resize that keeps the size and grows only the disk (the Android pane's Grow the disk). */
export function cloudLaneJobGrowsDiskOnly(job: CloudLaneJobSnapshot): job is CloudLaneJobSnapshot & { diskGb: number } {
  const { from, to } = cloudLaneJobSizes(job);
  return job.kind === "resize" && from === to && typeof job.diskGb === "number" && job.diskGb > 0;
}

// ---------------------------------------------------------------------------
// The account's ADE Cloud lanes, one list (`cloud.lanes`, `ade cloud lanes`)
// ---------------------------------------------------------------------------

/** Why a lane's computer is gone: a saved chat's `computer.reason`, or a kept lane's (`inactive` is the old 30-day rule). */
export type CloudComputerFate = "you" | "freed" | "idle" | "plan" | "automation" | "project" | "launch" | "other" | "inactive";

/** A kept lane's server reason as the fate people read. */
export const CLOUD_KEPT_LANE_FATE: Record<CloudLaneWithoutComputer["reason"], CloudComputerFate> = {
  freed: "freed",
  idle_cleanup: "idle",
  plan_limit: "plan",
  inactive: "inactive",
};

/** What happened to a lane's computer, in one sentence; `when` is " on Nov 18" or "". */
export function cloudComputerFateSentence(fate: CloudComputerFate | null | undefined, when: string): string {
  switch (fate) {
    case "you":
      return `You deleted its computer${when}.`;
    case "freed":
      return `You freed its computer${when}.`;
    case "idle":
      return `${BRAND.NAME} deleted its computer${when} because it wasn't used.`;
    case "plan":
      return `${BRAND.NAME} deleted its computer${when} to fit your plan.`;
    case "inactive":
      return `${BRAND.NAME} deleted its computer${when} after 30 days without use.`;
    case "automation":
      return `Its automation finished${when}, and ${BRAND.NAME} deleted its computer.`;
    case "project":
      return `Its project's computers were deleted${when}.`;
    case "launch":
      return `Its launch didn't finish, so ${BRAND.NAME} deleted its computer${when}.`;
    default:
      return `Its computer was deleted${when}.`;
  }
}

/**
 * Where a lane is: on a computer (`awake`, `asleep`, `starting`, `stopping`,
 * `deleting`, `error`), or `computer_deleted`: the lane and its chats stay,
 * and the next message makes a new computer on its branch.
 */
export type CloudLaneEntryState = "awake" | "asleep" | "starting" | "stopping" | "deleting" | "error" | "computer_deleted";

export type CloudLaneEntry = {
  laneId: string;
  name: string;
  /** The branch, as the lane's computer or its kept record named it; null when ADE never learned it. */
  branch: string | null;
  /** `github.com/owner/repo`, or null. */
  projectOrigin: string | null;
  state: CloudLaneEntryState;
  /** The computer the lane lives on; null when it was deleted. */
  computer: {
    instanceId: string;
    machineKey: string | null;
    name: string | null;
    sizeLabel: string;
    hoursRate: number | null;
    lastUsedAt: string | null;
    /** The idle cleanup's planned delete (ISO); "Keep it" (`ade cloud lanes keep`) stops it. */
    deletesAt: string | null;
    diskGb: number | null;
    /** A DAEX Cloud Mac's phase and word (absent on Linux): `state` stays in the shared states, this says it as a Mac does. */
    mac?: { phase: CloudMacPhase; label: string };
  } | null;
  /** Why and when its computer went, for `computer_deleted`; `sentence` is the one line people read. */
  deleted: { at: string | null; fate: CloudComputerFate; sentence: string } | null;
  /** When the person archived it (ISO). Only for a lane with no computer: one on a computer is archived there. */
  archivedAt?: string;
  /** Saved chats of this lane on ADE Cloud (the account's newest, so a large account may count fewer). */
  chats: number;
  /** Its newest lane backup: the work not on GitHub that ADE saved at rest. */
  backup: { commits: number; files: number; savedAt: string; bytes: number } | null;
  /** The account machine keys its saved chats and backups are kept under (a delete clears them). */
  machineKeys: string[];
  /** Opens the lane in ADE on any device (`ade://` and `https://ade-app.dev/open/lane`). */
  link: string;
};

export type CloudLanesAnswer = {
  lanes: CloudLaneEntry[];
  /** Parts ADE couldn't read (the computers, the kept lanes, the chats, the backups), each as a sentence. */
  unread: string[];
  /** A filter picked these (a project, --deleted, --stale): an empty list means none matched. */
  filtered?: boolean;
};

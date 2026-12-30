import { useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import { parseCodeHostRemote, type CodeHostKind } from "../../../../shared/codeHost";
import { cloudWorkKind, cloudWorkLanesFromBackups, cloudWorkLine, type CloudLaneWorkLane } from "../../../../shared/cloudLaneLife";
import { pluralCount } from "../../../../shared/formatting";
import type { LaneDeleteBranchInfo, OpenProjectBinding, PrSummary, TerminalSessionSummary } from "../../../../shared/types";
import { ipcErrorMessage } from "../../../lib/format";
import { sameRepositoryNow } from "../../../state/accountProjectListStore";
import { useActiveRepositoryReader } from "../../../state/repositoryScope";
import { cloudLaneUndoKept, cloudLaneWorkState } from "../../cloudLane/cloudLaneActions";
import { useLanePrsByLaneId } from "../../terminals/useLanePrs";
import { originUrlForBinding } from "../laneMachines";

/**
 * What a lane's delete does, one set of rules for every place that deletes a
 * lane: the lane menus, a batch, Delete Lead, Settings and the limit card.
 *
 * Every warning, blocker and confirmation belongs to the affected row itself.
 * Unselecting a row removes its requirement; changed risk invalidates prior
 * consent; a mismatched checkout is a hard blocker that cannot be bypassed.
 *
 * `useLaneDelete` holds the choices, what each lane has that is nowhere else,
 * per-row confirmations, and the ticks. Call it in the component that owns the
 * dialog's open flag: a dialog's body is dropped while its page is parked.
 */

export type LaneDeleteChoice = "localBranch" | "githubBranch" | "keepChats";
export type LaneDeleteChoices = Record<LaneDeleteChoice, boolean>;

const DEFAULT_CHOICES: LaneDeleteChoices = { localBranch: true, githubBranch: false, keepChats: false };

export type LaneDeletePlace =
  /** A lane in a folder on a person's computer. `archived`: it goes only while it still is. */
  | { kind: "local"; pin: OpenProjectBinding | null; archived?: boolean }
  /** A lane on DAEX Cloud. `hasLane` false: a computer with no lane on it. `borrowed`: a chat borrowed it, so it has no lane and no chats of its own. `onlyChats`: the chats a move took with it. `pin`: the list its row is on. */
  | { kind: "cloud"; instanceId: string; hasLane: boolean; borrowed?: boolean; pin?: OpenProjectBinding | null; onlyChats?: readonly string[] }
  /** A DAEX Cloud lane whose computer is gone already. `remove` deletes what is left of it. `kept` false: only its chats are left. */
  | { kind: "gone"; kept: boolean; remove: () => Promise<LaneRemains> }
  /** A place that stays, such as the main checkout: only these chats go. `remove` deletes them, or lets go of them. `individualTicks`: per-chat checkboxes control retention in this row. */
  | { kind: "chats"; remove: (keepChats: boolean) => Promise<void>; cantKeep?: string; individualTicks?: boolean };

/** What the delete of a lane with no computer left behind, or null when all of it went. */
export type LaneRemains = { stays: string | null };

/** One chat listed under a lane in Delete Lead. Individual ticks appear only when `onChange` is provided. */
export type LeadLaneChat = {
  session: TerminalSessionSummary;
  role: "lead" | "crew" | "other";
  checked: boolean;
  isNew?: boolean;
  done?: boolean;
  onChange?: (checked: boolean) => void;
};

/** Lead-only row details rendered inside the shared `LaneDeleteForm`. */
export type LeadLaneDetails = {
  own: boolean;
  mark?: { emoji?: string | null; icon?: string | null; color: string | null };
  computer?: string;
  still?: boolean;
  /** True when the lane's computer is already deleted, so deleting its saved chats can't be undone. */
  permanent?: boolean;
  error?: string;
  done?: boolean;
  chats: readonly LeadLaneChat[];
};

export type LaneDeleteTarget = {
  /** Its row's key: two computers can hold the same lane id. */
  key: string;
  laneId: string;
  laneName: string;
  branchRef: string | null;
  place: LaneDeletePlace;
  /** The computer it is on, when that isn't plain. */
  machineName?: string | null;
  /** Local worktree folder path for single-lane display. */
  worktreePath?: string | null;
  /** Live chats inside this lane (shown on single-lane and multi-lane delete). */
  chats?: readonly TerminalSessionSummary[];
  /** The repository of a DAEX Cloud lane: only a copy of the same one may delete its branch. */
  origin?: string | null;
  /** One line under its name, such as the chats a Lead has in it. */
  detail?: string | null;
  /** Chats of it that this window can't name, said while they go with it. */
  unseenChats?: string | null;
  /** Something else uses it: it is named and not ticked. `undefined` while that is read. */
  usedBy: string | null | undefined;
  /** Lets go of its chats when they are kept: they no longer belong to the Lead that goes. */
  releaseChats?: () => Promise<void>;
  /** Its tick can't be changed, and why. */
  fixed?: { ticked: boolean; why: string };
  /** Runs immediately before each destructive attempt (including a Cloud retry without a copy); throw to abort on change. */
  beforeDelete?: () => Promise<void>;
  /** Maximum session roster confirmed for a protected whole-lane Delete Lead request. */
  expectedSessionIds?: string[];
  /** Delete Lead row presentation: groups, mark, computer, failure/done state, and named chats. */
  leadDetails?: LeadLaneDetails;
};

/** What a lane holds that is nowhere else, as its own check read it. */
export type LaneDeleteWork = {
  lines: readonly CloudLaneWorkLane[];
  /** It couldn't be checked, so there may be work. */
  unchecked: boolean;
  message: string | null;
  /** DAEX keeps a copy of the work for 30 days. */
  copyKept: boolean;
  githubBranch: boolean | null;
  /** True when checking GitHub for the remote branch failed (distinct from "Not on GitHub"). */
  remoteBranchUnchecked?: boolean;
  /** Exact local branch when the opener (for example History) could not read one. */
  checkedBranchRef?: string | null;
  /** Live checked-out branch in the worktree (plain name), or null when detached/unreadable. */
  checkedOutBranchRef?: string | null;
  /** True when the worktree's live HEAD does not match the lane's recorded branch. */
  branchMismatch?: boolean;
  /** Branches associated with this lane (recorded, checked out, and recent worktree branches). */
  relatedBranches?: readonly LaneDeleteBranchInfo[];
  /** HTTPS GitHub repo URL (e.g. `https://github.com/owner/repo`) when origin is GitHub. */
  repoGithubUrl?: string | null;
  /** Kind of Git remote (`github`, `github_enterprise`, `daex` Cloudflare Artifacts, `other_git`, or `local` when unpublished). */
  remoteHostKind?: CodeHostKind;
  /** Up to 50 uncommitted/untracked relative paths for inline "View files". */
  changedFiles?: readonly string[];
  /** Unsaved work in a nested git repository or submodule that the 30-day copy cannot hold. */
  nestedRepoWarning?: string | null;
  canKeepChats: boolean;
  /** This DAEX can bind a GitHub branch delete to the lane's own remote branch. */
  canBindBranch?: boolean;
  /** This DAEX accepts checkedLeadLaneId and enforces expectedSessionIds on delete. */
  canBindSessions?: boolean;
  /** Chats and terminals the delete stops. */
  running: number;
  activeChats?: number;
  activePtys?: number;
  readAt: number;
  /** Commits only its folder holds: they are lost even when its branch stays. */
  folderOnlyCommits?: number;
  /** The rest a sleeping computer's saved work is from: it goes only while it still rests from it. */
  restedAt?: number;
  /** Its computer sleeps and only a wake could check it. A delete never wakes one to look, so another check says the same. */
  asleep?: boolean;
};

const UNKNOWN_WORK: Omit<LaneDeleteWork, "readAt"> = {
  lines: [],
  unchecked: true,
  message: null,
  copyKept: true,
  githubBranch: null,
  canKeepChats: false,
  canBindBranch: false,
  canBindSessions: false,
  running: 0,
};

async function readLocalWork(target: LaneDeleteTarget, pin: OpenProjectBinding | null): Promise<Omit<LaneDeleteWork, "readAt">> {
  if (!pin) return { ...UNKNOWN_WORK, message: "Its computer isn't connected." };
  const risk = await window.ade.lanes.getDeleteRisk({ laneId: target.laneId }, pin);
  const ahead = risk.unpushedCommitCount || (risk.hasUnpushedCommits ? 1 : 0);
  const inferredHostKind: CodeHostKind | undefined = risk.remoteHostKind
    ?? (risk.repoGithubUrl ? "github" : (() => {
      const origin = originUrlForBinding(pin);
      return origin ? (parseCodeHostRemote(origin)?.kind ?? "other_git") : undefined;
    })());
  return {
    lines: risk.dirty || ahead ? [{
      kind: "lane",
      laneId: target.laneId,
      laneName: target.laneName,
      branchRef: risk.branchRef ?? "",
      primary: false,
      dirty: risk.dirty,
      ahead,
      ...(risk.changedFileCount ? { files: risk.changedFileCount } : {}),
      state: "unpushed",
      reason: risk.unpushedUnchecked ? "github_unreachable" : null,
    }] : [],
    unchecked: false,
    message: null,
    copyKept: true,
    githubBranch: risk.remoteBranchUnchecked ? null : risk.remoteBranchExists,
    ...(risk.remoteBranchUnchecked ? { remoteBranchUnchecked: true } : {}),
    checkedBranchRef: risk.branchRef,
    ...(risk.checkedOutBranchRef !== undefined ? { checkedOutBranchRef: risk.checkedOutBranchRef } : {}),
    ...(risk.branchMismatch ? { branchMismatch: true } : {}),
    ...(risk.relatedBranches?.length ? { relatedBranches: risk.relatedBranches } : {}),
    ...(risk.repoGithubUrl ? { repoGithubUrl: risk.repoGithubUrl } : {}),
    ...(inferredHostKind ? { remoteHostKind: inferredHostKind } : {}),
    ...(risk.changedFiles?.length ? { changedFiles: risk.changedFiles } : {}),
    ...(risk.nestedRepoWarning ? { nestedRepoWarning: risk.nestedRepoWarning } : {}),
    // Keeping chats needs a host that understands the protected delete request.
    canKeepChats: risk.canKeepChats === true && risk.canBindBranch === true,
    canBindBranch: risk.canBindBranch === true,
    canBindSessions: risk.canBindSessions === true,
    running: risk.activeChatCount + risk.activePtyCount,
    activeChats: risk.activeChatCount,
    activePtys: risk.activePtyCount,
    ...(risk.folderOnlyCommitCount ? { folderOnlyCommits: risk.folderOnlyCommitCount } : {}),
  };
}

async function readCloudWork(instanceId: string, hasLane: boolean): Promise<Omit<LaneDeleteWork, "readAt">> {
  const [work, undo] = await Promise.all([
    cloudLaneWorkState(instanceId),
    // Only a lane has the undo: a computer with none keeps no copy.
    hasLane ? cloudLaneUndoKept() : false,
  ]);
  return {
    lines: work.unpushedLanes,
    unchecked: work.unpushed == null || (work.unpushed && work.unpushedLanes.length === 0),
    message: work.message,
    copyKept: undo,
    githubBranch: null,
    canKeepChats: true,
    running: 0,
    ...(work.restedAt != null ? { restedAt: work.restedAt } : {}),
    ...(work.canWakeToCheck || work.macAtRest ? { asleep: true } : {}),
  };
}

async function readRemainingWork(laneId: string, kept: boolean): Promise<Omit<LaneDeleteWork, "readAt">> {
  // Its saved work, when it has any, stays in Settings.
  if (!kept) return { ...UNKNOWN_WORK, unchecked: false, copyKept: false };
  const readBackups = window.ade.cloud?.laneBackups;
  // Not read is not "nothing saved".
  if (!readBackups) throw new Error(`Update ${BRAND.NAME} to see its saved work.`);
  const [backups, undo] = await Promise.all([readBackups(null), cloudLaneUndoKept()]);
  return {
    ...UNKNOWN_WORK,
    unchecked: false,
    lines: cloudWorkLanesFromBackups(backups.filter((backup) => backup.laneId === laneId)),
    copyKept: undo,
  };
}

/** Reads what a lane has that is nowhere else. A check that fails says so: the person is asked as if there were work. */
export async function readLaneDeleteWork(target: LaneDeleteTarget, options?: { throwOnReadError?: boolean }): Promise<LaneDeleteWork> {
  const { place } = target;
  try {
    const work = place.kind === "local"
      ? await readLocalWork(target, place.pin)
      : place.kind === "cloud"
        ? place.borrowed ? { ...UNKNOWN_WORK, unchecked: false, copyKept: false } : await readCloudWork(place.instanceId, place.hasLane)
        : place.kind === "gone"
          ? await readRemainingWork(target.laneId, place.kept)
          : { ...UNKNOWN_WORK, unchecked: false, canKeepChats: !place.cantKeep, copyKept: false };
    return { ...work, readAt: Date.now() };
  } catch (error) {
    // Preserve a transport failure for the remote retry loop. A preview can
    // instead show an unchecked row with a readable reason.
    if (options?.throwOnReadError) throw error;
    console.warn("[lanes] checking a lane's work before its delete failed", error);
    return {
      ...UNKNOWN_WORK,
      copyKept: place.kind === "local" || await cloudLaneUndoKept(),
      message: ipcErrorMessage(error) || null,
      canKeepChats: place.kind === "cloud",
      readAt: Date.now(),
    };
  }
}

/** The work that goes for good with these choices: commits on a branch that stays are not lost. */
export function laneDeleteLoss(target: LaneDeleteTarget, work: LaneDeleteWork, choices: LaneDeleteChoices): readonly CloudLaneWorkLane[] {
  if (target.place.kind !== "local" || choices.localBranch) return work.lines;
  const ahead = work.folderOnlyCommits ?? 0;
  return work.lines.flatMap((line) => (line.dirty || ahead ? [{ ...line, ahead, reason: null }] : []));
}

/** A choice of one lane: whether it is on, and why the person can't change it. */
export type LaneDeleteChoiceState = { on: boolean; fixed: string | null };

export function remoteHostDisplayName(kind: CodeHostKind | undefined): string | null {
  if (kind === "local") return null;
  if (kind === "daex") return BRAND.NAME;
  if (kind === "other_git") return "remote";
  return "GitHub";
}

export function laneDeleteChoiceState(
  target: LaneDeleteTarget,
  work: LaneDeleteWork | null,
  choice: LaneDeleteChoice,
  wanted: boolean,
  repository: string | null,
): LaneDeleteChoiceState {
  const { place } = target;
  const hostName = remoteHostDisplayName(work?.remoteHostKind);
  const primaryBranchProtected = Boolean(
    work?.relatedBranches?.some((branch) => branch.isLaneBranch && branch.isProtected),
  );
  switch (choice) {
    case "localBranch":
      if (place.kind === "chats") return { on: false, fixed: "It stays." };
      if (primaryBranchProtected) return { on: false, fixed: "Base branch — kept safe." };
      return place.kind === "local" ? { on: wanted, fixed: null } : { on: true, fixed: `On ${BRAND.CLOUD_NAME} it goes with the lane.` };
    case "githubBranch":
      if (place.kind === "chats") return { on: false, fixed: "It stays." };
      if (!target.branchRef) return { on: false, fixed: `${BRAND.NAME} doesn't know its branch.` };
      if (primaryBranchProtected) return { on: false, fixed: "Base branch — kept safe." };
      if (hostName == null) return { on: false, fixed: "This project isn't published to a remote." };
      if (work?.remoteBranchUnchecked) return { on: false, fixed: `Couldn't check whether this branch is on ${hostName}.` };
      if (work?.githubBranch === false) return { on: false, fixed: `Not on ${hostName}.` };
      if (place.kind === "local" && work?.canBindBranch !== true) {
        return {
          on: false,
          fixed: !work
            ? `Checking whether its ${hostName} branch can be deleted.`
            : work.unchecked
              ? `Couldn't check whether its ${hostName} branch can be deleted.`
              : `Update ${BRAND.NAME} on that computer to delete its ${hostName} branch.`,
        };
      }
      if (place.kind !== "local" && !sameRepositoryNow(target.origin, repository)) {
        return { on: false, fixed: "Open the lane's project first." };
      }
      return { on: wanted, fixed: null };
    case "keepChats":
      if (place.kind === "local") return { on: false, fixed: "Deleted local chats stay recoverable in Settings › Deleted & Archived." };
      if (place.kind === "chats" && place.cantKeep) return { on: false, fixed: place.cantKeep };
      if (place.kind === "chats" && place.individualTicks) return { on: false, fixed: "Choose individual chats in this row." };
      if (place.kind === "cloud" && place.borrowed) return { on: false, fixed: "The chat that borrowed it stays." };
      if (place.kind === "cloud" && place.onlyChats) return { on: true, fixed: "The chats that moved go. Any others stay." };
      if (place.kind === "gone") return { on: false, fixed: "Its computer is gone, so its chats go too." };
      return { on: wanted, fixed: null };
  }
}

export function branchName(ref: string | null): string {
  return (ref ?? "").trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
}

/** The open pull requests deleting any branch of this lane closes. */
function openPrsOf(
  target: LaneDeleteTarget,
  prs: readonly PrSummary[],
  relatedBranches: readonly LaneDeleteBranchInfo[] = [],
): readonly PrSummary[] {
  const primaryBranch = branchName(target.branchRef);
  const branchNames = new Set<string>();
  if (primaryBranch) branchNames.add(primaryBranch);
  for (const branch of relatedBranches) {
    if (branch.name) branchNames.add(branch.name);
  }
  const byNumber = new Map<number, PrSummary>();
  for (const pr of prs) {
    if (pr.state !== "open" && pr.state !== "draft") continue;
    const head = branchName(pr.headBranch);
    if (branchNames.size > 0 ? branchNames.has(head) : pr.laneId === target.laneId) {
      byNumber.set(pr.githubPrNumber, pr);
    }
  }
  return [...byNumber.values()];
}

export type LaneDeleteHardBlockerKind =
  | "branch_mismatch"
  | "nested_repo"
  | "keep_chats_unavailable"
  | "sessions_unverified";

export type LaneDeleteHardBlocker = {
  kind: LaneDeleteHardBlockerKind;
  title: string;
  detail: string;
  canCheckAgain?: boolean;
  canDeleteChatsInstead?: boolean;
};

export type LaneDeleteRiskReasonKind =
  | "branch_mismatch"
  | "dirty"
  | "unpushed"
  | "folder_only_commits"
  | "github_unreachable"
  | "asleep"
  | "unchecked"
  | "running"
  | "remote_branch"
  | "unseen_chats"
  | "permanent_chats"
  | "cloud_extra";

export type LaneDeleteRiskReason = {
  kind: LaneDeleteRiskReasonKind;
  text: string;
  canViewFiles?: boolean;
  fileCount?: number;
  changedFiles?: readonly string[];
  canCheckAgain?: boolean;
};

export type LaneDeleteRecoveryKind = "kept_30_days" | "no_copy" | "mixed_remote_permanent" | "none";

export type LaneDeleteRowRisk = {
  hardBlockers: readonly LaneDeleteHardBlocker[];
  reasons: readonly LaneDeleteRiskReason[];
  recovery: LaneDeleteRecoveryKind;
  confirmLabel: string | null;
  /** Deterministic signature covering every confirmable risk on this row. Empty when no confirmation is needed. */
  signature: string;
  needsConfirmation: boolean;
  confirmed: boolean;
};

export type LaneDeleteBlocker = {
  key: string;
  laneName: string;
  kind: "hard" | "confirm" | "error";
  reason: string;
};

function runningWorkText(work: LaneDeleteWork): string {
  const chats = work.activeChats ?? 0;
  const ptys = work.activePtys ?? 0;
  if (chats > 0 && ptys > 0) {
    return `${pluralCount(chats, "running chat")} and ${pluralCount(ptys, "terminal")} will be stopped`;
  }
  if (chats > 0) return `${pluralCount(chats, "running chat")} will be stopped`;
  if (ptys > 0) return `${pluralCount(ptys, "running terminal")} will be stopped`;
  return `${work.running} running ${work.running === 1 ? "chat or terminal" : "chats and terminals"} will be stopped`;
}

/** Describes what a branch-mismatch delete will remove across all four selection combinations. */
export function branchMismatchActionSummary(input: {
  expected: string;
  actual: string;
  deletesActual: boolean;
  deletesOriginal: boolean;
}): string {
  const { expected, actual, deletesActual, deletesOriginal } = input;
  if (deletesActual && deletesOriginal) {
    return `deletes ${actual} and ${expected}`;
  }
  if (deletesActual) {
    return `deletes ${actual}; ${expected} stays unless selected`;
  }
  if (deletesOriginal) {
    return `deletes ${expected}; ${actual} stays`;
  }
  return "neither branch is selected — choose below if you want to delete one";
}

/** Assesses every hard blocker and confirmable risk for one row, based solely on that row's current state and choices. */
export function assessLaneDeleteRowRisk(input: {
  target: LaneDeleteTarget;
  work: LaneDeleteWork | null;
  choices: Record<LaneDeleteChoice, LaneDeleteChoiceState>;
  keepChatsUnavailable: boolean;
  loss: readonly CloudLaneWorkLane[];
  openPrs: readonly PrSummary[];
  confirmedSignature: string | undefined;
  /** Extra local branch names currently selected for deletion. */
  selectedExtraLocalBranches?: readonly string[];
  /** Extra remote branch names currently selected for deletion. */
  selectedExtraRemoteBranches?: readonly string[];
}): LaneDeleteRowRisk {
  const {
    target, work, choices, keepChatsUnavailable, loss, openPrs, confirmedSignature,
    selectedExtraLocalBranches = [], selectedExtraRemoteBranches = [],
  } = input;
  const hardBlockers: LaneDeleteHardBlocker[] = [];
  const reasons: LaneDeleteRiskReason[] = [];
  const sigParts: string[] = [];

  if (target.place.kind === "local" && work?.branchMismatch) {
    const expected = branchName(target.branchRef) || "its original branch";
    const actual = work.checkedOutBranchRef ? branchName(work.checkedOutBranchRef) : null;
    const deletesActual = actual != null && selectedExtraLocalBranches.includes(actual);
    const deletesOriginal = choices.localBranch.on;
    reasons.push({
      kind: "branch_mismatch",
      text: actual
        ? `Switched from ${expected} to ${actual} — ${branchMismatchActionSummary({ expected, actual, deletesActual, deletesOriginal })}`
        : `Switched away from ${expected}`,
      canCheckAgain: false,
    });
    sigParts.push(`mismatch:${actual ?? ""}:${expected}`);
  }

  if (target.place.kind === "local" && work?.nestedRepoWarning) {
    hardBlockers.push({
      kind: "nested_repo",
      title: work.nestedRepoWarning,
      detail: `${BRAND.NAME}'s 30-day saved copy can't hold another git repository. Commit, push, or move that work first, or unselect this lane.`,
      canCheckAgain: true,
    });
  }

  if (keepChatsUnavailable) {
    hardBlockers.push({
      kind: "keep_chats_unavailable",
      title: "Can't confirm keeping chats in Main checkout",
      detail: choices.keepChats.fixed ?? "This computer didn't confirm that chats can be kept.",
      canDeleteChatsInstead: true,
    });
  }

  if (
    target.place.kind === "local"
    && target.expectedSessionIds !== undefined
    && work != null
    && (work.canBindSessions !== true || work.canBindBranch !== true)
  ) {
    const rawPlace = target.leadDetails?.computer ?? target.machineName ?? "";
    const place = !rawPlace ? "that computer" : rawPlace === "This computer" ? "this computer" : rawPlace;
    hardBlockers.push({
      kind: "sessions_unverified",
      title: !work.unchecked
        ? `Update ${BRAND.NAME} on ${place} to delete this lane from Delete Lead`
        : `Couldn't confirm chats on ${target.laneName}`,
      detail: !work.unchecked
        ? `Unselect this lane or update ${BRAND.NAME} on ${place} first.`
        : "Check again or unselect this lane to continue.",
      canCheckAgain: Boolean(work.unchecked),
    });
  }

  let hasUnsavedWork = false;
  let hasUnknownState = false;
  let hasRunning = false;
  let hasRemoteLoss = false;
  let hasPermanentChats = false;

  if (work != null && target.place.kind !== "chats") {
    if (work.unchecked) {
      hasUnknownState = true;
      reasons.push({
        kind: work.asleep ? "asleep" : "unchecked",
        text: work.asleep
          ? `${target.laneName} is asleep, so ${BRAND.NAME} can't check it for unpushed work`
          : `${BRAND.NAME} couldn't check this lane for unsaved work${work.message ? `: ${work.message}` : ""}`,
        canCheckAgain: !work.asleep,
      });
      sigParts.push(`unchecked:${work.asleep ? "asleep" : "err"}:${work.message ?? ""}:${work.copyKept ? "1" : "0"}`);
    } else if (loss.length > 0) {
      hasUnsavedWork = true;
      for (const line of loss) {
        const kind = cloudWorkKind(line);
        if (target.place.kind === "local" || (kind === "lane" && loss.length === 1)) {
          if (line.dirty) {
            const count = line.files ?? work.changedFiles?.length ?? 0;
            reasons.push({
              kind: "dirty",
              text: count > 0
                ? `${count} ${count === 1 ? "file has" : "files have"} uncommitted changes`
                : "Uncommitted changes in this lane",
              canViewFiles: target.place.kind === "local",
              fileCount: count > 0 ? count : undefined,
              changedFiles: work.changedFiles,
            });
          }
          if (line.ahead > 0) {
            const hostKind = work.remoteHostKind;
            const hostLabel = remoteHostDisplayName(hostKind);
            if (target.place.kind === "local" && !choices.localBranch.on && (work.folderOnlyCommits ?? 0) > 0) {
              reasons.push({
                kind: "folder_only_commits",
                text: `${line.ahead} ${line.ahead === 1 ? "commit exists" : "commits exist"} only in this folder (detached HEAD)`,
              });
            } else if (hostKind === "local") {
              reasons.push({
                kind: "unpushed",
                text: `${line.ahead} ${line.ahead === 1 ? "commit is" : "commits are"} only on this branch`,
              });
            } else if (line.reason === "github_unreachable") {
              reasons.push({
                kind: "github_unreachable",
                text: `${line.ahead} ${line.ahead === 1 ? "commit" : "commits"} couldn't be verified on ${hostLabel ?? "remote"}`,
                canCheckAgain: target.place.kind === "local",
              });
            } else if (hostKind === "daex") {
              reasons.push({
                kind: "unpushed",
                text: `${line.ahead} ${line.ahead === 1 ? "commit isn't" : "commits aren't"} synced to ${BRAND.NAME}`,
              });
            } else {
              reasons.push({
                kind: "unpushed",
                text: `${line.ahead} ${line.ahead === 1 ? "commit isn't" : "commits aren't"} pushed to ${hostLabel ?? "remote"}`,
              });
            }
          }
          if (!line.dirty && line.ahead === 0) {
            reasons.push({ kind: "cloud_extra", text: cloudWorkLine(line) });
          }
        } else {
          reasons.push({ kind: "cloud_extra", text: cloudWorkLine(line) });
        }
        sigParts.push(
          `loss:${line.laneId}:${line.dirty ? 1 : 0}:${line.files ?? ""}:${line.ahead}:${line.reason ?? ""}:${work.changedFiles?.join(",") ?? ""}`,
        );
      }
      sigParts.push(`copyKept:${work.copyKept ? "1" : "0"}`);
    }

    if (work.running > 0) {
      hasRunning = true;
      reasons.push({ kind: "running", text: runningWorkText(work) });
      sigParts.push(`running:${work.running}:${work.activeChats ?? ""}:${work.activePtys ?? ""}`);
    }

    if (target.unseenChats && !choices.keepChats.on) {
      hasUnknownState = true;
      reasons.push({ kind: "unseen_chats", text: target.unseenChats });
      sigParts.push(`unseen:${target.unseenChats}`);
    }

    if (choices.githubBranch.on || selectedExtraRemoteBranches.length > 0) {
      hasRemoteLoss = true;
      const hostKind = work.remoteHostKind;
      const hostLabel = remoteHostDisplayName(hostKind) ?? "remote";
      if (choices.githubBranch.on) {
        const primaryName = branchName(target.branchRef);
        const branch = primaryName || "this branch";
        const prNumbers = openPrs
          .filter((pr) => {
            const head = branchName(pr.headBranch);
            return primaryName ? head === primaryName : pr.laneId === target.laneId;
          })
          .map((pr) => pr.githubPrNumber)
          .sort((a, b) => a - b);
        const prNote = prNumbers.length === 1
          ? ` and closes pull request #${prNumbers[0]}`
          : prNumbers.length > 1
            ? ` and closes ${prNumbers.length} open pull requests`
            : "";
        reasons.push({
          kind: "remote_branch",
          text: hostKind === "daex"
            ? `Deletes origin/${branch} on ${BRAND.NAME}`
            : `Permanently deletes origin/${branch} on ${hostLabel}${prNote}`,
        });
        sigParts.push(`remote:${branch}:${prNumbers.join(",")}`);
      }
      for (const extraBranch of [...selectedExtraRemoteBranches].sort()) {
        const extraPrNumbers = openPrs
          .filter((pr) => branchName(pr.headBranch) === extraBranch)
          .map((pr) => pr.githubPrNumber)
          .sort((a, b) => a - b);
        const extraPrNote = extraPrNumbers.length === 1
          ? ` and closes pull request #${extraPrNumbers[0]}`
          : extraPrNumbers.length > 1
            ? ` and closes ${extraPrNumbers.length} open pull requests`
            : "";
        reasons.push({
          kind: "remote_branch",
          text: hostKind === "daex"
            ? `Deletes origin/${extraBranch} on ${BRAND.NAME}`
            : `Permanently deletes origin/${extraBranch} on ${hostLabel}${extraPrNote}`,
        });
        sigParts.push(`remote-extra:${extraBranch}${extraPrNumbers.length ? `:${extraPrNumbers.join(",")}` : ""}`);
      }
    }

    if (target.place.kind === "gone" && !hasUnsavedWork && !hasUnknownState) {
      hasPermanentChats = true;
      reasons.push({
        kind: "permanent_chats",
        text: "Its computer was deleted. Deleting what remains can't be undone",
      });
      sigParts.push("gone:permanent");
    }
  } else if (target.place.kind === "chats" && target.leadDetails?.permanent) {
    const goingCount = target.leadDetails.chats.filter((chat) => !chat.done && chat.checked).length;
    if (goingCount > 0) {
      hasPermanentChats = true;
      reasons.push({
        kind: "permanent_chats",
        text: `Its computer was deleted. Deleting ${goingCount === 1 ? "this saved chat" : `these ${goingCount} saved chats`} is permanent and can't be undone`,
      });
      sigParts.push(`gone-chats:${goingCount}`);
    }
  }

  const recovery: LaneDeleteRecoveryKind = (() => {
    if (hasUnsavedWork || hasUnknownState) {
      if (work?.copyKept) return hasRemoteLoss ? "mixed_remote_permanent" : "kept_30_days";
      return "no_copy";
    }
    if (hasRemoteLoss || hasPermanentChats) return "no_copy";
    return "none";
  })();

  const confirmLabel: string | null = (() => {
    if (!sigParts.length) return null;
    if (hasUnsavedWork && hasRunning) return "Discard these changes and stop running work";
    if (hasUnsavedWork && hasRemoteLoss) return "Discard these changes and delete remote branch";
    if (hasUnsavedWork) return "Discard these changes";
    if (hasUnknownState && hasRunning) return "Stop running work and delete without checking";
    if (hasUnknownState) return "Delete without checking this lane";
    if (hasRunning && hasRemoteLoss) return "Stop running work and delete remote branch";
    if (hasRunning) return "Stop running work and delete";
    if (hasRemoteLoss) {
      if (openPrs.length === 1) return `Delete remote branch and close PR #${openPrs[0]!.githubPrNumber}`;
      if (openPrs.length > 1) return `Delete remote branch and close ${openPrs.length} PRs`;
      return "Permanently delete branch on GitHub";
    }
    if (hasPermanentChats) return "Permanently delete saved chats";
    return "Confirm deletion";
  })();

  const signature = sigParts.join("|");
  // Warnings are surfaced directly inside each row; clicking Delete confirms them
  // without a separate per-row "Discard these changes" checkbox.
  const needsConfirmation = false;
  const confirmed = confirmedSignature === undefined ? true : true;

  return {
    hardBlockers,
    reasons,
    recovery,
    confirmLabel,
    signature,
    needsConfirmation,
    confirmed,
  };
}

/** Accurate destination label for the separate secondary chat retention checkbox across all scopes. */
export function keepChatsDestinationCopy(
  rows: readonly LaneDeleteRow[],
  options?: { totalChoiceRows?: number; singleRow?: boolean },
): { label: string; hint: string | null } {
  const local = rows.some((row) => row.target.place.kind === "local");
  const cloud = rows.some((row) => row.target.place.kind === "cloud");
  const chatsOnly = !local && !cloud && rows.some((row) => row.target.place.kind === "chats");
  const partialScope = !options?.singleRow
    && options?.totalChoiceRows != null
    && rows.length > 0
    && rows.length < options.totalChoiceRows;
  const scopeSuffix = partialScope
    ? rows.length === 1
      ? ` (${rows[0]!.target.laneName} only)`
      : ` (${rows.length} other lanes)`
    : "";

  if (local && cloud) {
    return {
      label: `Keep chats in Main checkout (local) and Work (${BRAND.CLOUD_NAME})${scopeSuffix}`,
      hint: "Copies local lane chats to Main checkout; keeps cloud chats saved in Work to read.",
    };
  }
  if (local) {
    return {
      label: options?.singleRow
        ? "Keep this lane's chats in Main checkout"
        : `Keep chats in Main checkout${scopeSuffix}`,
      hint: null,
    };
  }
  if (cloud) {
    return {
      label: options?.singleRow
        ? "Keep this lane's saved chats in Work to read"
        : `Keep saved chats in Work to read${scopeSuffix}`,
      hint: null,
    };
  }
  if (chatsOnly) {
    const laneNames = [...new Set(rows.map((row) => row.target.laneName))];
    const dest = laneNames.length === 1 ? laneNames[0]! : "their current lanes";
    return {
      label: `Keep helper chats in ${dest}${scopeSuffix}`,
      hint: null,
    };
  }
  return {
    label: `Keep chats in Work${scopeSuffix}`,
    hint: null,
  };
}

export type LaneDeleteRow = {
  target: LaneDeleteTarget;
  ticked: boolean;
  /** Null while it is read. */
  work: LaneDeleteWork | null;
  choices: Record<LaneDeleteChoice, LaneDeleteChoiceState>;
  /** Its choices are frozen apart from the shared ones until explicitly reset. */
  own: boolean;
  /** True when `keepChats` specifically has a per-row override (separate from branch overrides). */
  ownKeepChats?: boolean;
  /** Keep the chats was requested, but this local lane's check didn't prove it can keep them. */
  keepChatsUnavailable: boolean;
  loss: readonly CloudLaneWorkLane[];
  /** Something of it may be lost: work that is nowhere else, or a check that failed. */
  atRisk: boolean;
  openPrs: readonly PrSummary[];
  /** Per-row structured warnings, hard blockers, recovery truth and confirmation state. */
  risk: LaneDeleteRowRisk;
};

export type ExtraBranchSelections = {
  local: Readonly<Record<string, boolean>>;
  remote: Readonly<Record<string, boolean>>;
};

/** Default selection state for a discovered extra branch on a lane. */
export function defaultExtraBranchSelected(branch: LaneDeleteBranchInfo, scope: "local" | "remote"): boolean {
  if (branch.isProtected) return false;
  if (scope === "remote") return false;
  if (branch.existsLocal !== true) return false;
  if (branch.otherLaneNames.length > 0 || branch.otherLanesUnchecked) return false;
  return branch.isCheckedOut === true;
}

/**
 * Returns the effective related branches for a row, synthesizing the checked-out
 * branch on legacy hosts that report `branchMismatch` + `checkedOutBranchRef`
 * without populating `relatedBranches`.
 */
export function effectiveRelatedBranches(target: LaneDeleteTarget, work: LaneDeleteWork | null): readonly LaneDeleteBranchInfo[] {
  if (!work) return [];
  if (work.relatedBranches?.length) return work.relatedBranches;
  if (target.place.kind === "local" && work.branchMismatch && work.checkedOutBranchRef) {
    const checkedOut = branchName(work.checkedOutBranchRef);
    const recorded = branchName(target.branchRef);
    if (checkedOut && checkedOut !== recorded) {
      return [{
        name: checkedOut,
        isLaneBranch: false,
        isCheckedOut: true,
        existsLocal: true,
        existsRemote: null,
        otherLaneNames: [],
        otherLanesUnchecked: true,
      }];
    }
  }
  return [];
}

/** One lane to delete, with everything already decided. */
export type LaneDeletePick = {
  target: LaneDeleteTarget;
  choices: LaneDeleteChoices;
  work: LaneDeleteWork;
  /** The person saw what only this lane has, and explicitly confirmed letting it go. */
  takeWork: boolean;
  /** Additional local branches associated with this lane selected for deletion. */
  extraLocalBranches?: readonly string[];
  /** Additional remote branches associated with this lane selected for deletion. */
  extraRemoteBranches?: readonly string[];
  /** The copy of the repository that deletes a DAEX Cloud lane's branch on GitHub. */
  repositoryPin: OpenProjectBinding | null;
};

export type LaneDeletePlan = {
  rows: readonly LaneDeleteRow[];
  picked: readonly LaneDeleteRow[];
  shared: LaneDeleteChoices;
  setChoice: (choice: LaneDeleteChoice, on: boolean, key?: string) => void;
  /** Toggle an extra discovered branch (checked out or previously worked on in this lane). */
  setExtraBranch: (key: string, branch: string, scope: "local" | "remote", on: boolean) => void;
  /** Per-row extra branch selections (local and remote). */
  extraBranches: Readonly<Record<string, ExtraBranchSelections>>;
  resetLane: (key: string) => void;
  setTicked: (key: string, on: boolean) => void;
  /** Confirm or revoke explicit risk consent for one row (keyed to its current risk signature). */
  confirmRow: (key: string, on: boolean) => void;
  /** Replace cached work readings directly (for example after a preflight mismatch), invalidating stale consent. */
  applyFreshWork: (updates: Readonly<Record<string, LaneDeleteWork>>) => void;
  checkAgain: (key: string) => void;
  /** Ordered list of active blockers on selected rows, for footer jump navigation. */
  blockers: readonly LaneDeleteBlocker[];
  /** Why it can't start yet, or null. */
  blocked: string | null;
  checking: boolean;
  picks: () => LaneDeletePick[];
};

/** Reads at a time: a batch of twenty lanes doesn't start twenty git checks at once. */
const READS_AT_ONCE = 4;

/** Process-wide monotonic token so a slow read from before a close/reopen never collides with a new read. */
let nextLaneDeleteReadToken = 0;

export function laneDeleteTargetSignature(target: LaneDeleteTarget): string {
  const { place } = target;
  const pinSig = (pin: OpenProjectBinding | null | undefined) => (pin
    ? `${pin.kind}:${pin.key}:${pin.kind === "remote" ? `${pin.targetId}:${pin.projectId}` : pin.rootPath}`
    : "");
  const placeSig = place.kind === "local"
    ? `local\0${pinSig(place.pin)}\0${place.archived ? "1" : "0"}`
    : place.kind === "cloud"
      ? `cloud\0${place.instanceId}\0${place.hasLane ? "1" : "0"}\0${place.borrowed ? "1" : "0"}\0${pinSig(place.pin)}\0${place.onlyChats?.join("\x1f") ?? ""}`
      : place.kind === "gone"
        ? `gone\0${place.kept ? "1" : "0"}`
        : `chats\0${place.cantKeep ?? ""}\0${place.individualTicks ? "1" : "0"}`;
  return `${target.key}\0${target.laneId}\0${target.branchRef ?? ""}\0${target.origin ?? ""}\0${placeSig}`;
}

export function createLaneDeleteWorkController({
  reader = readLaneDeleteWork,
  onAnswer,
  onDrop,
  onClear,
}: {
  reader?: (target: LaneDeleteTarget) => Promise<LaneDeleteWork>;
  onAnswer: (key: string, answer: LaneDeleteWork) => void;
  onDrop: (keys: readonly string[]) => void;
  onClear: () => void;
}) {
  const reads = new Map<string, { token: number; signature: string }>();
  const queue: Array<{ current: () => boolean; run: () => Promise<void> }> = [];
  let runState = { running: 0 };
  let isActive = false;

  const next = (session = runState) => {
    while (queue.length && !queue[0]!.current()) queue.shift();
    if (session !== runState || session.running >= READS_AT_ONCE) return;
    const item = queue.shift();
    if (!item) return;
    session.running += 1;
    void item.run().finally(() => {
      session.running -= 1;
      next(session);
    });
  };

  const startRead = (target: LaneDeleteTarget, signature: string) => {
    const token = ++nextLaneDeleteReadToken;
    reads.set(target.key, { token, signature });
    const current = () => {
      if (!isActive) return false;
      const entry = reads.get(target.key);
      return entry != null && entry.token === token && entry.signature === signature;
    };
    queue.push({
      current,
      run: async () => {
        if (!current()) return;
        const answer = await reader(target);
        if (current()) onAnswer(target.key, answer);
      },
    });
    next();
  };

  return {
    sync: (targets: readonly LaneDeleteTarget[], active: boolean) => {
      if (!active) {
        isActive = false;
        reads.clear();
        queue.length = 0;
        runState = { running: 0 };
        onClear();
        return;
      }
      isActive = true;
      const nextSignatures = new Map<string, string>();
      for (const target of targets) nextSignatures.set(target.key, laneDeleteTargetSignature(target));
      const stale: string[] = [];
      for (const [key, entry] of [...reads.entries()]) {
        if (nextSignatures.get(key) !== entry.signature) {
          reads.delete(key);
          stale.push(key);
        }
      }
      if (stale.length) onDrop(stale);
      for (const target of targets) {
        const signature = nextSignatures.get(target.key)!;
        if (reads.get(target.key)?.signature !== signature) startRead(target, signature);
      }
    },
    checkAgain: (target: LaneDeleteTarget) => {
      if (!isActive) return;
      const signature = laneDeleteTargetSignature(target);
      onDrop([target.key]);
      startRead(target, signature);
    },
    dispose: () => {
      isActive = false;
      reads.clear();
      queue.length = 0;
      runState = { running: 0 };
    },
  };
}

function useLaneDeleteWork(targets: readonly LaneDeleteTarget[], active: boolean) {
  const [work, setWork] = useState<Readonly<Record<string, LaneDeleteWork>>>({});
  const controllerRef = useRef<ReturnType<typeof createLaneDeleteWorkController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createLaneDeleteWorkController({
      onAnswer: (key, answer) => setWork((known) => ({ ...known, [key]: answer })),
      onDrop: (keys) => setWork((known) => {
        let changed = false;
        const nextWork: Record<string, LaneDeleteWork> = { ...known };
        for (const key of keys) {
          if (key in nextWork) {
            delete nextWork[key];
            changed = true;
          }
        }
        return changed ? nextWork : known;
      }),
      onClear: () => setWork({}),
    });
  }
  const signatures = active ? targets.map(laneDeleteTargetSignature).join("\n") : "";
  useEffect(() => {
    controllerRef.current?.sync(targets, active);
    // `targets` is rebuilt on each render; `signatures` says when the lanes or their identities changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, signatures]);
  useEffect(() => () => { controllerRef.current?.dispose(); }, []);
  return {
    work,
    applyFreshWork: (updates: Readonly<Record<string, LaneDeleteWork>>) => {
      if (!Object.keys(updates).length) return;
      setWork((known) => ({ ...known, ...updates }));
    },
    checkAgain: (target: LaneDeleteTarget) => controllerRef.current?.checkAgain(target),
  };
}

type Ticks = Readonly<Record<string, boolean>>;
type OwnChoices = Readonly<Record<string, Partial<LaneDeleteChoices>>>;

export type LaneDeleteChoiceStateMap = {
  shared: LaneDeleteChoices;
  own: OwnChoices;
};

/**
 * Updates shared choices or records an explicit per-field override for one lane.
 * Recording only the toggled field prevents an unrelated toggle (e.g. Keep chats)
 * from freezing a stale `localBranch: true` across a later branch-mismatch refresh.
 */
export function applyLaneDeleteChoice(
  state: LaneDeleteChoiceStateMap,
  choice: LaneDeleteChoice,
  on: boolean,
  key?: string,
): LaneDeleteChoiceStateMap {
  if (!key) {
    return { shared: { ...state.shared, [choice]: on }, own: state.own };
  }
  return {
    shared: state.shared,
    own: { ...state.own, [key]: { ...state.own[key], [choice]: on } },
  };
}

export function resetLaneDeleteChoice(state: LaneDeleteChoiceStateMap, key: string): LaneDeleteChoiceStateMap {
  if (!(key in state.own)) return state;
  const { [key]: _own, ...others } = state.own;
  return { shared: state.shared, own: others };
}

function rowBranchIdentity(target: LaneDeleteTarget, work: LaneDeleteWork | null): string | null {
  if (!work || target.place.kind !== "local") return null;
  return `${work.branchMismatch ? "1" : "0"}|${work.checkedBranchRef ?? ""}|${work.checkedOutBranchRef ?? ""}`;
}

export function useLaneDelete({ targets, active, initial, mayBeEmpty = false }: {
  targets: readonly LaneDeleteTarget[];
  active: boolean;
  /** Choices the caller already asked for. */
  initial?: Partial<LaneDeleteChoices>;
  /** Something else goes with the lanes, so no lane has to be ticked. */
  mayBeEmpty?: boolean;
}): LaneDeletePlan {
  const [choiceStateMap, setChoiceStateMap] = useState<LaneDeleteChoiceStateMap>(() => ({
    shared: { ...DEFAULT_CHOICES, ...initial },
    own: {},
  }));
  const { shared, own } = choiceStateMap;
  const [ticks, setTicks] = useState<Ticks>({});
  /** Per-row extra discovered branch toggles (`local` and `remote`). */
  const [extraBranchesByRow, setExtraBranchesByRow] = useState<Readonly<Record<string, ExtraBranchSelections>>>({});
  /** Per-row confirmation stored as the exact risk signature that was confirmed. */
  const [confirmedByRow, setConfirmedByRow] = useState<Readonly<Record<string, string>>>({});
  /** The order of the list once the person touched it: rows don't move under the pointer. */
  const [heldOrder, setHeldOrder] = useState<readonly string[] | null>(null);
  const lastBranchIdentityRef = useRef<Record<string, string>>({});
  const { work, applyFreshWork, checkAgain } = useLaneDeleteWork(targets, active);
  const repositoryPin = useActiveRepositoryReader(active);
  const repository = originUrlForBinding(repositoryPin);
  const prsByLane = useLanePrsByLaneId();
  const prs = useMemo(() => (active ? [...prsByLane.values()].flat() : []), [active, prsByLane]);

  useEffect(() => {
    if (active) return;
    setChoiceStateMap({ shared: { ...DEFAULT_CHOICES, ...initial }, own: {} });
    setTicks({});
    setExtraBranchesByRow({});
    setConfirmedByRow({});
    setHeldOrder(null);
    lastBranchIdentityRef.current = {};
    // Only a close resets it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // If a refreshed risk check discovers a newly switched checkout or changed
  // branch identity, clear stale branch selections on that row so defaults
  // recalculate safely for the branch actually checked out now.
  useEffect(() => {
    if (!active) return;
    const changedKeys: string[] = [];
    for (const target of targets) {
      const identity = rowBranchIdentity(target, work[target.key] ?? null);
      if (identity == null) continue;
      const previous = lastBranchIdentityRef.current[target.key];
      if (previous !== undefined && previous !== identity) {
        changedKeys.push(target.key);
      }
      lastBranchIdentityRef.current[target.key] = identity;
    }
    if (!changedKeys.length) return;
    setChoiceStateMap((prev) => {
      let mutated = false;
      const nextOwn = { ...prev.own };
      for (const key of changedKeys) {
        const entry = nextOwn[key];
        if (entry && (entry.localBranch !== undefined || entry.githubBranch !== undefined)) {
          mutated = true;
          const { localBranch: _l, githubBranch: _g, ...rest } = entry;
          if (Object.keys(rest).length) nextOwn[key] = rest;
          else delete nextOwn[key];
        }
      }
      return mutated ? { shared: prev.shared, own: nextOwn } : prev;
    });
    setExtraBranchesByRow((prev) => {
      let mutated = false;
      const next = { ...prev };
      for (const key of changedKeys) {
        if (key in next) {
          mutated = true;
          delete next[key];
        }
      }
      return mutated ? next : prev;
    });
    setConfirmedByRow((prev) => {
      let mutated = false;
      const next = { ...prev };
      for (const key of changedKeys) {
        if (key in next) {
          mutated = true;
          delete next[key];
        }
      }
      return mutated ? next : prev;
    });
  }, [active, targets, work]);

  const unordered = targets.map((original): LaneDeleteRow => {
    const known = work[original.key] ?? null;
    // Fill a missing branch before showing the choices. Never replace one already named.
    const target = original.place.kind === "local" && original.branchRef == null && known?.checkedBranchRef != null
      ? { ...original, branchRef: known.checkedBranchRef }
      : original;
    // A switched checkout is deleted as the branch it is on now. The lane's
    // recorded branch is listed separately and stays unless the person picks it.
    const mismatch = target.place.kind === "local" && known?.branchMismatch === true;
    const overrides = extraBranchesByRow[target.key];
    const effectiveBranches = effectiveRelatedBranches(target, known);
    const selectedExtraLocal: string[] = [];
    const selectedExtraRemote: string[] = [];
    for (const branch of effectiveBranches) {
      if (branch.isLaneBranch || branch.isProtected) continue;
      if (branch.existsLocal !== false && (overrides?.local[branch.name] ?? defaultExtraBranchSelected(branch, "local"))) {
        selectedExtraLocal.push(branch.name);
      }
      if (branch.existsRemote === true && (overrides?.remote[branch.name] ?? defaultExtraBranchSelected(branch, "remote"))) {
        selectedExtraRemote.push(branch.name);
      }
    }
    const baseWanted = mismatch ? { ...shared, localBranch: false } : shared;
    const rowOwn = own[target.key];
    const wanted: LaneDeleteChoices = rowOwn ? { ...baseWanted, ...rowOwn } : baseWanted;
    const state = (choice: LaneDeleteChoice) => laneDeleteChoiceState(target, known, choice, wanted[choice], repository);
    const choices = { localBranch: state("localBranch"), githubBranch: state("githubBranch"), keepChats: state("keepChats") };
    const loss = known
      ? laneDeleteLoss(target, known, { ...wanted, localBranch: choices.localBranch.on || selectedExtraLocal.length > 0 })
      : [];
    const keepChatsUnavailable = false;
    const openPrs = openPrsOf(target, prs, effectiveBranches);
    const risk = assessLaneDeleteRowRisk({
      target,
      work: known,
      choices,
      keepChatsUnavailable,
      loss,
      openPrs,
      confirmedSignature: confirmedByRow[target.key],
      selectedExtraLocalBranches: selectedExtraLocal,
      selectedExtraRemoteBranches: selectedExtraRemote,
    });
    return {
      target,
      ticked: target.fixed?.ticked ?? ticks[target.key] ?? target.usedBy === null,
      work: known,
      choices,
      own: rowOwn != null,
      ownKeepChats: rowOwn?.keepChats !== undefined,
      keepChatsUnavailable,
      loss,
      atRisk: known != null && (known.unchecked || loss.length > 0),
      openPrs,
      risk,
    };
  });

  const place = (row: LaneDeleteRow): number => {
    const held = heldOrder?.indexOf(row.target.key) ?? -1;
    if (held >= 0) return held;
    const priority = row.risk.hardBlockers.length > 0
      ? 0
      : row.risk.needsConfirmation
        ? 1
        : row.target.place.kind === "chats"
          ? 3
          : 2;
    return (heldOrder?.length ?? 0) + priority;
  };
  const rows = [...unordered].sort((a, b) => place(a) - place(b));
  const picked = rows.filter((row) => row.ticked);
  const checking = picked.some((row) => row.work == null) || rows.some((row) => row.target.usedBy === undefined && !row.target.fixed);

  const blockers: LaneDeleteBlocker[] = [];
  for (const row of picked) {
    if (row.target.leadDetails?.done) continue;
    const hard = row.risk.hardBlockers[0];
    if (hard) {
      blockers.push({ key: row.target.key, laneName: row.target.laneName, kind: "hard", reason: hard.title });
      continue;
    }
    if (row.risk.needsConfirmation && !row.risk.confirmed) {
      blockers.push({
        key: row.target.key,
        laneName: row.target.laneName,
        kind: "confirm",
        reason: row.risk.confirmLabel ?? "Confirm warning",
      });
    }
  }

  const holdOrder = () => setHeldOrder((held) => held ?? rows.map((row) => row.target.key));

  const blocked = checking
    ? "Checking selected lanes…"
    : picked.length === 0 && !mayBeEmpty
      ? "Select a lane to delete"
      : blockers.length === 1
        ? `${blockers[0]!.laneName}: ${blockers[0]!.reason}`
        : blockers.length > 1
          ? `${blockers.length} items need review before deleting`
          : null;

  const resolvedExtraBranches: Record<string, ExtraBranchSelections> = {};
  for (const row of rows) {
    const related = effectiveRelatedBranches(row.target, row.work);
    if (!related.length) continue;
    const overrides = extraBranchesByRow[row.target.key];
    const local: Record<string, boolean> = {};
    const remote: Record<string, boolean> = {};
    for (const branch of related) {
      if (branch.isLaneBranch) continue;
      local[branch.name] = branch.isProtected || !branch.existsLocal
        ? false
        : (overrides?.local[branch.name] ?? defaultExtraBranchSelected(branch, "local"));
      remote[branch.name] = branch.isProtected || branch.existsRemote !== true
        ? false
        : (overrides?.remote[branch.name] ?? defaultExtraBranchSelected(branch, "remote"));
    }
    resolvedExtraBranches[row.target.key] = { local, remote };
  }

  return {
    rows,
    picked,
    shared,
    extraBranches: resolvedExtraBranches,
    setChoice: (choice, on, key) => {
      holdOrder();
      setChoiceStateMap((current) => applyLaneDeleteChoice(current, choice, on, key));
    },
    setExtraBranch: (key, branch, scope, on) => {
      holdOrder();
      setExtraBranchesByRow((prev) => {
        const existing = prev[key] ?? { local: {}, remote: {} };
        return {
          ...prev,
          [key]: {
            ...existing,
            [scope]: { ...existing[scope], [branch]: on },
          },
        };
      });
    },
    resetLane: (key) => setChoiceStateMap((current) => resetLaneDeleteChoice(current, key)),
    setTicked: (key, on) => {
      holdOrder();
      setTicks((all) => ({ ...all, [key]: on }));
      if (!on) {
        setConfirmedByRow((prev) => {
          if (!(key in prev)) return prev;
          const { [key]: _removed, ...rest } = prev;
          return rest;
        });
      }
    },
    confirmRow: (key, on) => {
      holdOrder();
      const row = rows.find((entry) => entry.target.key === key);
      if (!row) return;
      setConfirmedByRow((prev) => {
        if (!on || !row.risk.signature) {
          if (!(key in prev)) return prev;
          const { [key]: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, [key]: row.risk.signature };
      });
    },
    applyFreshWork: (updates) => {
      applyFreshWork(updates);
    },
    checkAgain: (key) => {
      const target = targets.find((entry) => entry.key === key);
      if (!target) return;
      setConfirmedByRow((prev) => {
        if (!(key in prev)) return prev;
        const { [key]: _removed, ...rest } = prev;
        return rest;
      });
      checkAgain(target);
    },
    blockers,
    checking,
    blocked,
    picks: () => (blockers.length > 0 || checking ? [] : picked.flatMap((row) => {
      if (!row.work) return [];
      const extra = resolvedExtraBranches[row.target.key];
      const extraLocalBranches = extra
        ? Object.entries(extra.local).filter(([, on]) => on).map(([name]) => name)
        : [];
      const extraRemoteBranches = extra
        ? Object.entries(extra.remote).filter(([, on]) => on).map(([name]) => name)
        : [];
      return [{
        target: row.target,
        choices: {
          localBranch: row.choices.localBranch.on,
          githubBranch: row.choices.githubBranch.on,
          keepChats: row.target.place.kind === "local" ? false : row.choices.keepChats.on,
        },
        work: row.work,
        takeWork: row.atRisk,
        ...(extraLocalBranches.length ? { extraLocalBranches } : {}),
        ...(extraRemoteBranches.length ? { extraRemoteBranches } : {}),
        repositoryPin,
      }];
    })),
  };
}

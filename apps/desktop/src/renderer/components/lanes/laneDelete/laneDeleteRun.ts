import { captureError } from "../../../../shared/sentry/capture";
import { stripElectronErrorWrapper } from "../../../../shared/codedError";
import { BRAND } from "../../../../shared/brand";
import { DELETED_LANE_KEEP_DAYS } from "../../../../shared/laneCleanup";
import { readDeleteLaneTarget } from "../../../../shared/laneDeleteFollow";
import { isRemoteOutcomeUnknownError } from "../../../../shared/runtimeErrors";
import type { DeletedLaneSnapshot, DeleteLaneRequest, DeleteLaneResult, LaneDeleteProgress, OpenProjectBinding } from "../../../../shared/types";
import { createPendingLaneDeleteProgress } from "../../../lib/laneDeleteProgress";
import { sameBindingKey } from "../../../lib/pathUtils";
import { plainErrorText } from "../../../lib/plainError";
import { rootAppStoreApi, workViewStoreForProject, type AppStoreApi } from "../../../state/appStore";
import {
  confirmForeignLaneDeleted,
  requestCrossMachineLanesForMachine,
  unionSlotIdForBinding,
  waitForForeignLaneToLeave,
} from "../../../state/crossMachineLanes";
import { foreignLaneKey } from "../../../state/laneMachineRouting";
import { noteLaneDeleteHere } from "../../app/toast/laneDeletesHere";
import { openDeletedLanesAction, restoreSavedLaneAction } from "../../app/toast/savedLaneActions";
import { dismissToast, showToast, type ToastInput } from "../../app/toast/toastStore";
import { removeCloudLane } from "../../cloudLane/cloudLaneRemoval";
import { withChatPin } from "../../chat/chatMachinePin";
import { runLaneDeleteBatchWithConcurrency } from "../lanePageModel";
import { branchName, laneDeleteLoss, readLaneDeleteWork, remoteHostDisplayName, type LaneDeletePick, type LaneDeleteWork } from "./laneDeletePlan";

/** What one lane's delete did. */
export type LaneDeleteOutcome = {
  pick: LaneDeletePick;
  deleted: boolean;
  /** What stayed, and why: the whole lane when `deleted` is false. Empty when the person kept it. */
  stays: readonly string[];
  /** Nothing broke, it can't go yet. */
  later?: boolean;
  /** DAEX keeps a copy of its work. */
  copied?: boolean;
  /** The copy on the lane's own computer, which can be restored from the result. */
  saved?: DeletedLaneSnapshot | null;
  keptChats?: string | null;
};

/**
 * How long a deleted lane on another computer keeps its deleting state while
 * that computer is read again; the bound keeps a stalled read from holding it.
 */
const FOREIGN_LANE_DELETE_SETTLE_MS = 15_000;

function errorText(error: unknown, options?: { leadProtected?: boolean }): string {
  const text = stripElectronErrorWrapper(error instanceof Error ? error.message : String(error));
  if (options?.leadProtected && /lanes\.delete requires one laneId|laneId is required/i.test(text)) {
    return `Update ${BRAND.NAME} on that computer to delete this lane from Delete Lead.`;
  }
  // The check found nothing, and something changed since. A refusal that a second look can't change has no such advice.
  if (/enable force delete/i.test(text)) return "It has new changes since the check. Review its warning and try again.";
  return plainErrorText(error, `${BRAND.NAME} didn't get an answer. Try again in a moment.`);
}

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function lossFingerprint(pick: LaneDeletePick, answer: LaneDeleteWork): string {
  const effectiveLocalBranch = pick.choices.localBranch || Boolean(pick.extraLocalBranches?.length);
  const loss = laneDeleteLoss(pick.target, answer, { ...pick.choices, localBranch: effectiveLocalBranch })
    .map(({ kind, laneId, branchRef, dirty, files, ahead, reason }) =>
      JSON.stringify([kind, laneId, branchRef, dirty, files, ahead, reason]))
    .sort();
  const changedFiles = answer.changedFiles ? [...answer.changedFiles].sort() : [];
  const extraLocal = [...(pick.extraLocalBranches ?? [])].sort();
  const extraRemote = [...(pick.extraRemoteBranches ?? [])].sort();
  return JSON.stringify({ loss, changedFiles, extraLocal, extraRemote });
}

/**
 * Checks a single lane's fresh risk against what the person confirmed.
 * Returns null when safe to proceed, or the specific blocker reason.
 */
export function comparePreflightWork(pick: LaneDeletePick, fresh: LaneDeleteWork): string | null {
  const { target, work, choices } = pick;
  if (target.place.kind === "local") {
    // Stop preflight if the worktree checkout changed in ANY direction after
    // preview (match->mismatch, mismatch->match, branch B->C, or detached<->branch).
    // Compare raw trimmed checkout refs (without stripping `origin/`) and only
    // compare detached (`null`) transitions when at least one side reported checkout binding.
    const rawCheckout = (ref: string | null | undefined): string | null => {
      const trimmed = ref?.trim() ?? "";
      return trimmed.length > 0 ? trimmed.replace(/^refs\/heads\//, "") : null;
    };
    const confirmedCheckedOut = rawCheckout(work.checkedOutBranchRef);
    const freshCheckedOut = rawCheckout(fresh.checkedOutBranchRef);
    const canCompareDetached = work.canBindBranch === true || fresh.canBindBranch === true
      || confirmedCheckedOut != null || freshCheckedOut != null;
    const checkoutChanged = Boolean(fresh.branchMismatch) !== Boolean(work.branchMismatch)
      || (!work.unchecked && canCompareDetached && freshCheckedOut !== confirmedCheckedOut);
    if (checkoutChanged) {
      const expected = branchName(target.branchRef) || "this lane's branch";
      return freshCheckedOut
        ? `Folder switched to "${freshCheckedOut}" instead of "${confirmedCheckedOut ?? expected}". Review the branches and try again.`
        : `Checked-out branch changed from "${confirmedCheckedOut ?? expected}". Review the branches and try again.`;
    }
    if (fresh.nestedRepoWarning) return fresh.nestedRepoWarning;
    if (target.branchRef != null && fresh.checkedBranchRef !== target.branchRef) {
      return `The branch for ${target.laneName} changed. Review it before trying again.`;
    }
    if (work.canBindBranch && !fresh.canBindBranch) {
      return `This computer couldn't confirm branch protections for ${target.laneName}. Review it before trying again.`;
    }
  }
  if (choices.keepChats && !fresh.canKeepChats) {
    return `This computer can't keep chats for ${target.laneName}. Review its options before trying again.`;
  }
  const restedChanged = work.restedAt != null && fresh.restedAt !== work.restedAt;
  if (
    (fresh.unchecked && (!work.unchecked || !work.asleep || !fresh.asleep))
    || restedChanged
    || (work.asleep != null && fresh.asleep !== work.asleep)
    || (work.copyKept && !fresh.copyKept)
    || fresh.running > work.running
    || lossFingerprint(pick, fresh) !== lossFingerprint(pick, work)
  ) {
    return `The work or state of ${target.laneName} changed since it was checked. Review it before trying again.`;
  }
  return null;
}

export type LaneDeletePreflightResult = {
  ok: boolean;
  /** Per-row failure messages for rows that failed preflight. */
  issues: Record<string, string>;
  /** Updated work readings captured during preflight so the dialog immediately reflects fresh risk. */
  freshWork: Record<string, LaneDeleteWork>;
};

/**
 * Preflights all selected lane targets BEFORE starting any destructive delete.
 * Catches branch mismatches, nested repo blockers, newly dirty files, new commits,
 * and changed running state across the whole selection so no earlier lane is deleted
 * before a later lane blocks. Execution-time checks still run for races.
 */
export async function preflightLaneDeletePicks(picks: readonly LaneDeletePick[]): Promise<LaneDeletePreflightResult> {
  const issues: Record<string, string> = {};
  const freshWork: Record<string, LaneDeleteWork> = {};
  const checkable = picks.filter((pick) => pick.target.place.kind === "local" || pick.target.place.kind === "cloud");
  await runLaneDeleteBatchWithConcurrency(checkable, async (pick) => {
    const { target } = pick;
    try {
      const fresh = await readLaneDeleteWork(target, { throwOnReadError: target.place.kind === "local" });
      freshWork[target.key] = fresh;
      const problem = comparePreflightWork(pick, fresh);
      if (problem) issues[target.key] = problem;
    } catch (error) {
      issues[target.key] = errorText(error, { leadProtected: target.expectedSessionIds !== undefined });
    }
  });
  return { ok: Object.keys(issues).length === 0, issues, freshWork };
}

type RowMark = {
  /** The other computer it is on; null on the tab's own copy. */
  machineId: string | null;
  leave: () => void;
  /** Reads its list again, and takes the mark away once the lane has left it. */
  leaveWhenGone: () => void;
};

/**
 * Tracks the latest active delete operation per row key separately from the
 * mutable `LaneDeleteProgress` payload, so host progress events replacing the
 * store entry never orphan cleanup while overlapping deletes keep ownership.
 */
const rowDeleteOwnerByKey = new Map<string, symbol>();

/** Marks a lane's row as deleting, on the page of the project it is in. */
function markRow(store: AppStoreApi, pin: OpenProjectBinding, laneId: string): RowMark {
  const onTab = sameBindingKey(pin.key, store.getState().projectBinding?.key);
  // A lane on another computer is keyed the way the lists name it: a bare id would be this one's lane.
  const machineId = onTab ? null : unionSlotIdForBinding(pin);
  const key = machineId ? foreignLaneKey(machineId, laneId) : laneId;
  const owner = Symbol(key);
  rowDeleteOwnerByKey.set(key, owner);
  const { setLaneDeleteProgressByLaneId: setProgress } = store.getState();
  setProgress((rows) => ({ ...rows, [key]: createPendingLaneDeleteProgress(key) }));
  const leave = () => {
    if (rowDeleteOwnerByKey.get(key) !== owner) return;
    rowDeleteOwnerByKey.delete(key);
    setProgress((rows: Record<string, LaneDeleteProgress>) => {
      if (!rows[key]) return rows;
      const { [key]: _gone, ...others } = rows;
      return others;
    });
  };
  return {
    machineId,
    leave,
    leaveWhenGone: () => {
      if (machineId) {
        requestCrossMachineLanesForMachine(machineId);
        void waitForForeignLaneToLeave(machineId, laneId, FOREIGN_LANE_DELETE_SETTLE_MS).then(leave);
      } else {
        void store.getState().refreshLanes({ includeStatus: false }).catch(() => undefined).then(leave);
      }
    },
  };
}

function mentionsBranchName(text: string, branch: string): boolean {
  if (!branch) return false;
  const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^A-Za-z0-9_./-])${escaped}(?:$|[^A-Za-z0-9_./-])`).test(text);
}

function whatStayed(result: DeleteLaneResult, branch: string, hostLabel: string | null): string[] {
  return (result.warnings ?? []).map(({ step, message }) => {
    const why = plainErrorText(new Error(message), "Try again in a moment.");
    if (step === "git_branch_delete") {
      return mentionsBranchName(why, branch)
        ? `The branch ${branch} stays on that computer: ${why}`
        : `A branch stayed on that computer: ${why}`;
    }
    if (step === "git_remote_branch_delete") {
      return mentionsBranchName(why, branch)
        ? `The branch ${branch} stays on ${hostLabel ?? "remote"}: ${why}`
        : `A branch stayed on ${hostLabel ?? "remote"}: ${why}`;
    }
    return why;
  });
}

async function deleteLocalLane(store: AppStoreApi, pick: LaneDeletePick, pin: OpenProjectBinding | null): Promise<LaneDeleteOutcome> {
  const { target, choices } = pick;
  if (!pin) return { pick, deleted: false, stays: ["Its computer isn't connected."] };
  const canBind = pick.work.canBindBranch === true;
  const leadProtected = target.expectedSessionIds !== undefined;
  if (leadProtected && (!canBind || pick.work.canBindSessions !== true)) {
    return {
      pick,
      deleted: false,
      stays: [
        pick.work.unchecked
          ? "Couldn't confirm that this computer can verify the lane's chats. Open Delete again."
          : `Update ${BRAND.NAME} on that computer to delete this lane from Delete Lead.`,
      ],
    };
  }
  if ((choices.keepChats && (!canBind || pick.work.canKeepChats !== true)) || (choices.githubBranch && (!canBind || !target.branchRef))) {
    return { pick, deleted: false, stays: ["This computer couldn't confirm those choices. Open Delete again."] };
  }
  const common = {
    expectedBranchRef: target.branchRef,
    ...(pick.work.branchMismatch ? { allowBranchMismatch: true } : {}),
    ...(pick.extraLocalBranches?.length ? { extraLocalBranches: [...pick.extraLocalBranches] } : {}),
    ...(pick.extraRemoteBranches?.length ? { extraRemoteBranches: [...pick.extraRemoteBranches] } : {}),
    force: pick.takeWork,
    deleteBranch: choices.localBranch,
    ...(choices.githubBranch ? { deleteRemoteBranch: true, remoteName: "origin" } : {}),
    ...(choices.keepChats ? { keepChats: true } : {}),
    ...(target.place.kind === "local" && target.place.archived ? { onlyIfArchived: true } : {}),
  };
  let request: DeleteLaneRequest;
  try {
    request = leadProtected
      ? {
        checkedLeadLaneId: target.laneId,
        ...common,
        expectedSessionIds: [...target.expectedSessionIds!],
      }
      : {
        ...(canBind ? { checkedLaneId: target.laneId } : { laneId: target.laneId }),
        ...common,
      };
    readDeleteLaneTarget(request);
  } catch (error) {
    return { pick, deleted: false, stays: [errorText(error)] };
  }
  const row = markRow(store, pin, target.laneId);
  const ended = noteLaneDeleteHere(target.laneId);
  const { beforeDelete } = target;
  // A failed membership read can itself be a lost reply. Only a delete's
  // lost reply can be reconciled by looking for the lane on the other machine.
  let refusal: string | null = null;
  const check = beforeDelete && (async () => {
    try {
      await beforeDelete();
      refusal = null;
    } catch (error) {
      refusal = errorText(error);
      throw error;
    }
  });
  try {
    if (check) await check();
    const result: DeleteLaneResult = await withChatPin(pin, (chatPin) => window.ade.lanes.delete(
      request,
      chatPin,
      chatPin.kind === "remote" ? check : undefined,
    ));
    row.leaveWhenGone();
    const stays = whatStayed(result, branchName(target.branchRef), remoteHostDisplayName(pick.work.remoteHostKind));
    const kept = result.keptChats?.reopened.length ?? 0;
    const lost = result.keptChats?.failed ?? 0;
    if (choices.keepChats && (!result.keptChats || lost > 0)) {
      stays.push(`${kept > 0 ? count(lost, "chat") : "Its chats"} couldn't move to Main checkout. They are in Settings › Deleted & Archived.`);
    }
    return {
      pick,
      deleted: true,
      stays,
      copied: result.savedWork != null,
      saved: result.savedWork ?? null,
      keptChats: kept > 0 ? `${kept === 1 ? "Its chat continues" : `Its ${kept} chats continue`} in Main checkout.` : null,
    };
  } catch (error) {
    // The answer was lost, not the delete: a lane that left the list was deleted after all.
    const gone = refusal == null && row.machineId != null && isRemoteOutcomeUnknownError(error)
      && await confirmForeignLaneDeleted(row.machineId, target.laneId).catch((confirmError) => {
        captureError(confirmError, { fingerprint: ["lanes", "confirm-foreign-delete"] });
        return false;
      });
    if (!gone) console.warn("[lanes] deleting a lane failed", error);
    row.leave();
    if (row.machineId) requestCrossMachineLanesForMachine(row.machineId);
    return gone
      ? { pick, deleted: true, stays: [], copied: pick.takeWork }
      : { pick, deleted: false, stays: [refusal ?? errorText(error, { leadProtected })] };
  } finally {
    ended();
  }
}

/** Why the branch stays on GitHub, or null once it is gone. A lane that isn't in a folder here has no git of its own to ask. */
async function deleteGithubBranchOf({ target, repositoryPin }: LaneDeletePick): Promise<string | null> {
  const branch = branchName(target.branchRef);
  try {
    if (!repositoryPin) throw new Error("No copy of its project is open.");
    await window.ade.lanes.deleteGithubBranch({ branchRef: branch }, repositoryPin);
    return null;
  } catch (error) {
    console.warn("[lanes] deleting a lane's branch on GitHub failed", error);
    return `The branch ${branch} stays on GitHub: ${errorText(error)}`;
  }
}

async function deleteElsewhere(store: AppStoreApi, pick: LaneDeletePick, onStep: (message: string) => void): Promise<LaneDeleteOutcome> {
  const { target, choices, work } = pick;
  const { place, beforeDelete } = target;
  const stays: string[] = [];
  let copied = false;
  let keptChats: string | null = null;
  const row = place.kind === "cloud" && place.pin ? markRow(store, place.pin, target.laneId) : null;
  try {
    if (choices.keepChats && target.releaseChats) {
      if (beforeDelete) {
        // Releasing changes the parent. Check before that write and again
        // immediately before deleting, even if the release took a while.
        await beforeDelete();
        await target.releaseChats();
      } else {
        await target.releaseChats().catch((error) => console.warn("[lanes] releasing a Lead's kept chats failed", error));
      }
    }
    if (place.kind === "chats") {
      if (beforeDelete) await beforeDelete();
      await place.remove(choices.keepChats);
      return { pick, deleted: true, stays };
    }
    if (place.kind === "gone") {
      if (beforeDelete) await beforeDelete();
      const left = await place.remove();
      if (left.stays) stays.push(left.stays);
      copied = work.copyKept && laneDeleteLoss(target, work, choices).length > 0;
    } else if (place.kind === "cloud") {
      const done = await removeCloudLane({
        instanceId: place.instanceId,
        laneName: target.laneName,
        keepChats: choices.keepChats && !place.onlyChats,
        ...(place.onlyChats ? { onlyChats: place.onlyChats } : {}),
        work,
        beforeDelete,
        onStep,
      });
      if (!done.deleted) row?.leave();
      else row?.leaveWhenGone();
      if (!done.deleted) return { pick, deleted: false, stays: done.message ? [done.message] : [], ...(done.later ? { later: true } : {}) };
      copied = done.copied;
      if (done.withoutCopy && (choices.keepChats || place.onlyChats)) {
        stays.push("Unsaved chats and recent messages may have been lost. Check Work for saved chats.");
      } else if (choices.keepChats && !place.onlyChats) {
        if (done.chatsKept) keptChats = "Saved chats stay in Work to read.";
        else stays.push(`${BRAND.NAME} couldn't confirm that its chats were kept. Check Work.`);
      }
      if (done.chatsKept && !choices.keepChats && !place.onlyChats) {
        stays.push(`${BRAND.NAME} couldn't delete all its chats. Remove the rest in Work.`);
      }
    }
  } catch (error) {
    console.warn("[lanes] deleting a lane failed", error);
    row?.leave();
    return { pick, deleted: false, stays: [errorText(error)] };
  }
  if (choices.githubBranch) {
    onStep("Deleting its branch on GitHub…");
    const why = await deleteGithubBranchOf(pick);
    if (why) stays.push(why);
  }
  return { pick, deleted: true, stays, copied, keptChats };
}

/** What is deleted after the lanes, once all of them went: a Lead's own chat. */
export type LaneDeleteSubject = { name: string; remove: () => Promise<void> };

const RESULT_STAYS = 0;

function resultToast(outcomes: readonly LaneDeleteOutcome[], subject: { name: string; error: string | null } | null): Omit<ToastInput, "id"> | null {
  const lanes = outcomes.filter((outcome) => outcome.pick.target.place.kind !== "chats");
  const deleted = lanes.filter((outcome) => outcome.deleted);
  const only = !subject && outcomes.length === 1 ? outcomes[0]! : null;
  const notes = outcomes.flatMap((outcome) => {
    const name = outcome.pick.target.laneName;
    if (only) return outcome.stays;
    if (!outcome.deleted) return [`${name} stays${outcome.stays.length ? `: ${outcome.stays.join(" ")}` : "."}`];
    return outcome.stays.map((note) => `${name}: ${note}`);
  });
  const replayMask = { title: true, message: true };
  if (only && !only.deleted) {
    // The person kept it at the last question: nothing to report.
    if (!notes.length) return null;
    return {
      tone: only.later ? "info" : "error",
      title: only.later ? `${only.pick.target.laneName} isn't deleted yet` : `Couldn't delete ${only.pick.target.laneName}`,
      message: notes.join(" "),
      durationMs: RESULT_STAYS,
      replayMask,
    };
  }
  const copies = deleted.filter((outcome) => outcome.copied);
  if (copies.length) {
    const whose = only ? "its work" : `the work of ${copies.length === 1 ? copies[0]!.pick.target.laneName : count(copies.length, "lane")}`;
    notes.push(`${BRAND.NAME} keeps a copy of ${whose} for ${DELETED_LANE_KEEP_DAYS} days.`);
  }
  if (only?.keptChats) notes.push(only.keptChats);
  const incomplete = subject?.error != null || outcomes.some((outcome) => !outcome.deleted || outcome.stays.length > 0);
  const names = [
    ...(subject && !subject.error ? [subject.name] : []),
    ...(deleted.length === 0 ? [] : [
      deleted.length < lanes.length ? `${deleted.length} of ${count(lanes.length, "lane")}`
        : deleted.length === 1 ? deleted[0]!.pick.target.laneName : count(deleted.length, "lane"),
    ]),
  ];
  if (subject?.error) notes.unshift(`${subject.name} stays: ${subject.error}`);
  const saved = only?.saved ?? null;
  const savedOn = only?.pick.target.place.kind === "local" ? only.pick.target.place.pin : null;
  return {
    tone: !incomplete ? "success" : names.length ? "warning" : "error",
    title: names.length ? `Deleted ${names.join(" and ")}` : `Couldn't delete ${subject?.name ?? count(lanes.length, "lane")}`,
    ...(notes.length ? { message: notes.join("\n") } : {}),
    ...(incomplete ? { durationMs: RESULT_STAYS } : {}),
    replayMask,
    ...(copies.length ? {
      actions: [
        ...(saved && savedOn ? [restoreSavedLaneAction(saved, savedOn, laneDeleteToastId(outcomes.map((outcome) => outcome.pick)))] : []),
        openDeletedLanesAction(savedOn),
      ],
    } : {}),
  };
}

function laneDeleteToastId(picks: readonly LaneDeletePick[]): string {
  const place = picks[0]?.target.place;
  // A move's own notices about the computer use this id too.
  if (picks.length === 1 && place?.kind === "cloud") return `cloud-lane-delete:${place.instanceId}`;
  return `lane-delete:${picks[0]?.target.key ?? "lead"}`;
}

/** The page of the project in front, for a delete that no page of its own started. */
export function laneDeleteStoreInFront(): AppStoreApi {
  const root = rootAppStoreApi.getState();
  return workViewStoreForProject(root.projectBinding?.key ?? root.project?.rootPath);
}

export type RunLaneDeletesOptions = {
  /** Preflight before deleting: omitted preflights local lanes only; `true` preflights both local and cloud lanes; `false` skips preflight when the caller already ran it. */
  preflight?: boolean;
  /** Suppress failure toast when a caller renders inline failures instead of a toast. */
  inlineFailures?: boolean;
  /** Reuse a toast id already opened by the caller (e.g. Delete Lead preflight) so the progress toast never flickers. */
  toastId?: string;
};

export type RunLaneDeletesResult = {
  outcomes: LaneDeleteOutcome[];
  done: boolean;
  subjectError?: string | null;
  preflightFailed?: boolean;
  freshWork?: Record<string, LaneDeleteWork>;
};

/**
 * Deletes the lanes the person confirmed in the background and says how it
 * went: one toast that follows it and turns into the result (what went, what
 * stayed and why), and a "deleting" mark on each lane's row. Callers close
 * their dialog before starting it so the person can walk away immediately.
 */
export async function runLaneDeletes(
  store: AppStoreApi,
  picks: readonly LaneDeletePick[],
  subject?: LaneDeleteSubject,
  options?: RunLaneDeletesOptions,
): Promise<RunLaneDeletesResult> {
  const id = options?.toastId ?? laneDeleteToastId(picks);
  const outcomes = new Map<LaneDeletePick, LaneDeleteOutcome>();
  const what = subject?.name ?? (picks.length === 1 ? picks[0]!.target.laneName : count(picks.length, "lane"));
  const follow = (step?: string) => showToast({
    id,
    tone: "info",
    busy: true,
    title: `Deleting ${what}`,
    ...(picks.length > 1 ? { message: `${outcomes.size} of ${picks.length} done${step ? ` · ${step}` : ""}` } : step ? { message: step } : {}),
    durationMs: 0,
    dismissible: false,
    replayMask: { title: true },
  });
  // Run preflight by default for local lanes even in background deletes (after
  // the dialog has closed) so newly switched checkouts, nested repos, or new
  // dirty work abort before deleting anything. Cloud lanes already run their
  // own freshness check and confirmation inside `removeCloudLane` unless the
  // caller explicitly requests full preflight (`preflight: true`). Callers that
  // already ran their own preflight (e.g. Delete Lead) pass `preflight: false`.
  const preflightPicks = options?.preflight === false
    ? []
    : options?.preflight === true
      ? picks
      : picks.filter((pick) => pick.target.place.kind === "local");
  let effectivePicks: readonly LaneDeletePick[] = picks;
  if (preflightPicks.length > 0) {
    follow();
    const check = await preflightLaneDeletePicks(preflightPicks);
    if (!check.ok) {
      const blockedOutcomes: LaneDeleteOutcome[] = picks.map((pick) => ({
        pick,
        deleted: false,
        stays: check.issues[pick.target.key] ? [check.issues[pick.target.key]!] : [],
      }));
      if (options?.inlineFailures) {
        dismissToast(id);
      } else {
        const result = resultToast(blockedOutcomes, subject ? { name: subject.name, error: null } : null);
        if (result) showToast({ id, ...result });
        else dismissToast(id);
      }
      return { outcomes: blockedOutcomes, done: false, preflightFailed: true, freshWork: check.freshWork };
    }
    effectivePicks = picks.map((pick) => {
      const fresh = check.freshWork[pick.target.key];
      return fresh ? { ...pick, work: fresh } : pick;
    });
  }

  const settle = (outcome: LaneDeleteOutcome) => {
    outcomes.set(outcome.pick, outcome);
    follow();
  };
  follow();
  const here = effectivePicks.filter((pick) => pick.target.place.kind === "local");
  const elsewhere = effectivePicks.filter((pick) => pick.target.place.kind !== "local");
  await Promise.all([
    runLaneDeleteBatchWithConcurrency(here, async (pick) => {
      settle(await deleteLocalLane(store, pick, pick.target.place.kind === "local" ? pick.target.place.pin : null));
    }),
    // One at a time: each may ask about its own work.
    (async () => {
      for (const pick of elsewhere) settle(await deleteElsewhere(store, pick, follow));
    })(),
  ]);
  const all = effectivePicks.map((pick) => outcomes.get(pick) ?? { pick, deleted: false, stays: [`${BRAND.NAME} didn't get to it.`] });
  const rowsDone = all.every((outcome) => outcome.deleted);
  let subjectError: string | null = null;
  if (subject && rowsDone) {
    try {
      await subject.remove();
    } catch (error) {
      subjectError = errorText(error);
    }
  }
  const done = rowsDone && subjectError == null;
  const reason = rowsDone ? subjectError : "Not all of its lanes or chats were deleted. Review the remaining items, then retry.";
  // When the calling dialog stays open to show inline progress + row errors, dismiss the
  // transient progress toast instead of overlapping the dialog footer with a clipped error toast.
  if (!done && options?.inlineFailures) {
    dismissToast(id);
  } else {
    // With no lanes, the chat's own "Deleted" notice with its Undo says it.
    const result = subject && !picks.length && !subjectError ? null : resultToast(all, subject ? { name: subject.name, error: reason } : null);
    if (result) showToast({ id, ...result });
    else dismissToast(id);
  }
  return { outcomes: all, done, ...(subject ? { subjectError } : {}) };
}

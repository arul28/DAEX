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
import { branchName, laneDeleteLoss, type LaneDeletePick } from "./laneDeletePlan";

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
  if (/enable force delete/i.test(text)) return "It has new changes since the check. Delete it again to see them.";
  return plainErrorText(error, `${BRAND.NAME} didn't get an answer. Try again in a moment.`);
}

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

type RowMark = {
  /** The other computer it is on; null on the tab's own copy. */
  machineId: string | null;
  leave: () => void;
  /** Reads its list again, and takes the mark away once the lane has left it. */
  leaveWhenGone: () => void;
};

/** Marks a lane's row as deleting, on the page of the project it is in. */
function markRow(store: AppStoreApi, pin: OpenProjectBinding, laneId: string): RowMark {
  const onTab = sameBindingKey(pin.key, store.getState().projectBinding?.key);
  // A lane on another computer is keyed the way the lists name it: a bare id would be this one's lane.
  const machineId = onTab ? null : unionSlotIdForBinding(pin);
  const key = machineId ? foreignLaneKey(machineId, laneId) : laneId;
  const { setLaneDeleteProgressByLaneId: setProgress } = store.getState();
  setProgress((rows) => ({ ...rows, [key]: createPendingLaneDeleteProgress(key) }));
  const leave = () => setProgress((rows: Record<string, LaneDeleteProgress>) => {
    if (!rows[key]) return rows;
    const { [key]: _gone, ...others } = rows;
    return others;
  });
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

function whatStayed(result: DeleteLaneResult, branch: string): string[] {
  return (result.warnings ?? []).map(({ step, message }) => {
    const why = plainErrorText(new Error(message), "Try again in a moment.");
    if (step === "git_branch_delete") return `The branch ${branch} stays on that computer: ${why}`;
    if (step === "git_remote_branch_delete") return `The branch ${branch} stays on GitHub: ${why}`;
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
    const stays = whatStayed(result, branchName(target.branchRef));
    const kept = result.keptChats?.reopened.length ?? 0;
    const lost = result.keptChats?.failed ?? 0;
    if (choices.keepChats && (!result.keptChats || lost > 0)) {
      stays.push(`${kept > 0 ? count(lost, "chat") : "Its chats"} couldn't move to the main checkout. They are in Settings › Deleted & Archived.`);
    }
    return {
      pick,
      deleted: true,
      stays,
      copied: result.savedWork != null,
      saved: result.savedWork ?? null,
      keptChats: kept > 0 ? `${kept === 1 ? "Its chat goes" : `Its ${kept} chats go`} on in the main checkout.` : null,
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

/**
 * Deletes the lanes the person confirmed and says how it went: one toast that
 * follows it and turns into the result (what went, what stayed and why), and a
 * "deleting" mark on each lane's row. Delete Lead can stay open for a retry. `subject`
 * goes last, and only when every lane went. Resolves with what each lane did.
 */
export async function runLaneDeletes(
  store: AppStoreApi,
  picks: readonly LaneDeletePick[],
  subject?: LaneDeleteSubject,
): Promise<{ outcomes: LaneDeleteOutcome[]; done: boolean; subjectError?: string | null }> {
  const id = laneDeleteToastId(picks);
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
  const settle = (outcome: LaneDeleteOutcome) => {
    outcomes.set(outcome.pick, outcome);
    follow();
  };
  follow();
  const here = picks.filter((pick) => pick.target.place.kind === "local");
  const elsewhere = picks.filter((pick) => pick.target.place.kind !== "local");
  await Promise.all([
    runLaneDeleteBatchWithConcurrency(here, async (pick) => {
      settle(await deleteLocalLane(store, pick, pick.target.place.kind === "local" ? pick.target.place.pin : null));
    }),
    // One at a time: each may ask about its own work.
    (async () => {
      for (const pick of elsewhere) settle(await deleteElsewhere(store, pick, follow));
    })(),
  ]);
  const all = picks.map((pick) => outcomes.get(pick) ?? { pick, deleted: false, stays: [`${BRAND.NAME} didn't get to it.`] });
  const rowsDone = all.every((outcome) => outcome.deleted);
  let subjectError: string | null = null;
  if (subject && rowsDone) {
    try {
      await subject.remove();
    } catch (error) {
      subjectError = errorText(error);
    }
  }
  // A blocked Lead was never attempted. Its row errors belong to those
  // rows, not to a second failure of the Lead chat itself.
  const reason = rowsDone ? subjectError : "Not all of its lanes or chats were deleted. Try again to finish.";
  // With no lanes, the chat's own "Deleted" notice with its Undo says it.
  const result = subject && !picks.length && !subjectError ? null : resultToast(all, subject ? { name: subject.name, error: reason } : null);
  if (result) showToast({ id, ...result });
  else dismissToast(id);
  return { outcomes: all, done: rowsDone && subjectError == null, ...(subject ? { subjectError } : {}) };
}

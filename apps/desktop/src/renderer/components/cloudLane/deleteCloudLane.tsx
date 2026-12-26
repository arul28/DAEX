import { useMemo } from "react";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { rootAppStoreApi } from "../../state/appStore";
import { adeCloudRunnersNow, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { ipcErrorMessage } from "../../lib/format";
import { dismissToast, showToast } from "../app/toast/toastStore";
import { openLaneDelete } from "../lanes/laneDelete/LaneDeleteDialog";
import { readLaneDeleteWork } from "../lanes/laneDelete/laneDeletePlan";
import { runLaneDeletes } from "../lanes/laneDelete/laneDeleteRun";
import { cloudLaneDeleteTarget } from "../lanes/laneDelete/laneDeleteTargets";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { confirmDialog } from "../ui/dialog";
import { CLOUD_LANE_LIFE_UNAVAILABLE, cloudLaneComputerOfLane, cloudLaneLifeAvailable, freeCloudLane } from "./cloudLaneActions";
import { cloudLaneDeleteUnderWay } from "./cloudLaneRemoval";
import { refreshCloudLanesWithoutComputer } from "./cloudLaneStores";
import { borrowedComputerName, borrowedComputerNoun } from "../../../shared/cloudRunnerDeleteWords";
import { BORROWED_COMPUTER_GOES } from "./borrowedLead";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

export { useCloudLaneDeletes, type CloudLaneDeletePhase } from "./cloudLaneRemoval";

/**
 * How long a failure (or a "do this next") at the end of a lane's delete,
 * free or push stays: until the person closes it. Those run for minutes, so
 * the person has often looked away by the time it ends; a timed toast would
 * go before anyone read it.
 */
export const CLOUD_LANE_JOB_RESULT_MS = 0;

/**
 * Deletes a cloud lane by its computer's id, for the places that have no more
 * than that: the dashboard, a lane or chat menu, a move that ended. It is the
 * same window and the same delete as for any lane (`openLaneDelete`).
 *
 * `askFirst`: the person has not confirmed anything yet, so the window always
 * shows. Without it the window shows only when something of the lane may be
 * lost. A computer that a chat borrowed holds no lane: one plain question.
 *
 * Account level (no pin). Resolves true when the lane was deleted.
 */
export async function deleteCloudLaneWithCheck(input: {
  instanceId: string;
  laneName: string;
  askFirst: boolean;
  /** The caller's choice, which the window starts from. */
  keepChats?: boolean;
  /** Only these saved chats go: the ones a move carried to another computer. */
  onlyChats?: readonly string[];
  /** Runs after a delete that worked (a list refresh, a selection clear). */
  onDeleted?: () => void;
}): Promise<boolean> {
  const { instanceId, laneName } = input;
  // An older preload can't delete a lane's computer: say so before any dialog.
  if (!cloudLaneLifeAvailable()) {
    showToast({ tone: "error", title: `Couldn't delete ${laneName}`, message: CLOUD_LANE_LIFE_UNAVAILABLE, durationMs: CLOUD_LANE_JOB_RESULT_MS, replayMask: { title: true } });
    return false;
  }
  // A second click while one runs: the first one's toast and row already say where it is.
  if (cloudLaneDeleteUnderWay(instanceId)) return false;
  const target = cloudLaneDeleteTarget(input);
  const choices = { localBranch: true, githubBranch: false, keepChats: input.keepChats === true };
  const finish = (deleted: boolean): boolean => {
    if (deleted) input.onDeleted?.();
    return deleted;
  };

  const borrowed = adeCloudRunnersNow().find((computer) => computer.instanceId === instanceId);
  if (borrowed) {
    const unnamed = laneName === borrowedComputerName(null, borrowed.os);
    if (input.askFirst && !await confirmDialog({
      title: `Delete ${unnamed ? `this ${borrowedComputerNoun(borrowed.os)}` : laneName}?`,
      message: BORROWED_COMPUTER_GOES,
      icon: <CloudMark size={16} brand />,
      confirmLabel: "Delete computer",
      destructive: true,
    })) return false;
    const work = { lines: [], unchecked: false, message: null, copyKept: false, githubBranch: null, canKeepChats: false, running: 0, readAt: Date.now() };
    return finish((await runLaneDeletes(rootAppStoreApi, [{ target, choices, work, takeWork: false, repositoryPin: null }])).done);
  }

  if (!input.askFirst) {
    const toastId = `cloud-lane-delete:${instanceId}`;
    showToast({
      id: toastId,
      tone: "info",
      busy: true,
      title: `Deleting ${laneName}`,
      message: "Checking for work that isn't on GitHub…",
      durationMs: 0,
      dismissible: false,
      replayMask: { title: true },
    });
    const work = await readLaneDeleteWork(target);
    if (!work.unchecked && work.lines.length === 0) {
      const { outcomes } = await runLaneDeletes(rootAppStoreApi, [{ target, choices, work, takeWork: false, repositoryPin: null }]);
      return finish(outcomes[0]?.deleted === true);
    }
    dismissToast(toastId);
  }
  const outcomes = await openLaneDelete({ targets: [target], initial: { keepChats: choices.keepChats } });
  return finish(outcomes?.[0]?.deleted === true);
}

/**
 * "Keep the lane, free its computer": asks once, then ADE pushes the work,
 * removes the computer and keeps the lane with its chats. The next message
 * makes a new computer. The ADE Cloud page and Manage lane both call this.
 * Resolves true when the computer was freed.
 */
export async function freeCloudLaneWithConfirm(input: {
  instanceId: string;
  laneName: string;
  onDone?: () => void;
  /** The caller already said what happens and the person confirmed (the limit card). */
  confirmed?: boolean;
  /**
   * A DAEX Cloud Mac: the free deletes the Mac and its drive. The server's job
   * pushes the lane's work first (`frees.ts`), starting a stopped Mac to do it;
   * it refuses a Mac whose drive is lost, so that one is never offered here.
   */
  mac?: { stopped: boolean } | null;
}): Promise<boolean> {
  const { instanceId, laneName, mac } = input;
  const ok = input.confirmed === true || await confirmDialog(mac
    ? {
      title: `Delete the Mac of ${laneName} and its drive?`,
      message: `${mac.stopped ? "Starts the Mac first, which uses credits for a few minutes. " : ""}The lane's work is pushed to GitHub; anything else on the drive is gone. The lane and its chats stay.`,
      icon: <CloudMark size={16} brand />,
      confirmLabel: "Delete the Mac",
      destructive: true,
      cancelLabel: "Cancel",
    }
    : {
      title: `Free the computer of ${laneName}?`,
      message: `${BRAND.NAME} pushes its work to GitHub, then removes the computer. The lane and its chats stay.`,
      icon: <CloudMark size={16} brand />,
      confirmLabel: "Free the computer",
      cancelLabel: "Cancel",
    });
  if (!ok) return false;
  // Waking it, pushing and removing it take minutes: say so until it ends, as a delete does.
  const toastId = `cloud-lane-free:${instanceId}`;
  showToast({
    id: toastId,
    tone: "info",
    busy: true,
    title: `Freeing ${laneName}'s computer`,
    message: `${BRAND.NAME} pushes its work to GitHub, then removes the computer. This can take a few minutes.`,
    durationMs: 0,
    dismissible: false,
    replayMask: { title: true },
  });
  try {
    const done = await freeCloudLane(instanceId);
    showToast({ id: toastId, tone: done.ok ? "success" : "error", title: done.ok ? `Freed ${laneName}'s computer` : `Kept ${laneName}'s computer`, message: done.message, durationMs: done.ok ? undefined : CLOUD_LANE_JOB_RESULT_MS, replayMask: { title: true } });
    return done.ok;
  } catch (error) {
    showToast({ id: toastId, tone: "error", title: `Couldn't free ${laneName}'s computer`, message: ipcErrorMessage(error) || "Try again in a moment.", durationMs: CLOUD_LANE_JOB_RESULT_MS, replayMask: { title: true } });
    return false;
  } finally {
    input.onDone?.();
    refreshCloudLanesWithoutComputer();
  }
}

/**
 * The lane hosts' (Lanes tab, Work and PRs lane menus) view of DAEX Cloud
 * lanes: whether a lane lives on its own DAEX Cloud computer. It follows the
 * lane computer index, so a component re-renders as reads arrive.
 */
export function useCloudLaneDelete() {
  const { computers } = useAdeCloudLaneComputers();
  return useMemo(() => ({
    isCloudLane: (pin: OpenProjectBinding | null | undefined, laneId: string): boolean => cloudLaneComputerOfLane(pin, laneId, computers) != null,
  }), [computers]);
}

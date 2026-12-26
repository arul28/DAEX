import { useMemo, useSyncExternalStore } from "react";
import { CloudArrowUp } from "@phosphor-icons/react";
import { cloudWorkLine, type CloudLaneDeleteOptions, type CloudLaneWorkLane, type CloudLaneWorkState } from "../../../shared/cloudLaneLife";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { adeCloudCloudComputersNow, adeCloudLaneComputersNow, adeCloudRunnersNow, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { requestCloudSavedChatsRead, requestCrossMachineLanesForMachine } from "../../state/crossMachineLanes";
import { ipcErrorMessage } from "../../lib/format";
import { dismissToast, getToasts, showToast } from "../app/toast/toastStore";
import { CloudMark, ADE_CLOUD_NAME } from "../remoteTargets/cloudBrand";
import { checkboxConfirmDialog, confirmDialog } from "../ui/dialog";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { CLOUD_LANE_LIFE_UNAVAILABLE, cloudLaneComputerOfLane, cloudLaneLifeAvailable, cloudLaneUndoKept, cloudLaneWorkState, deleteCloudLane, freeCloudLane, pushCloudLaneWork } from "./cloudLaneActions";
import { refreshCloudLanesWithoutComputer } from "./cloudLaneStores";
import { CloudLaneSavedWork } from "./CloudLaneSavedWork";
import { borrowedComputerName, borrowedComputerNoun } from "../../../shared/cloudRunnerDeleteWords";
import { BORROWED_COMPUTER_GOES, borrowedLead } from "./borrowedLead";
import { borrowedRunnersWarningForCloudInstances, readBorrowedComputersAgain } from "./cloudRunnerDeleteNotice";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

/**
 * Where a cloud lane's delete is, by computer, for the surfaces that show the
 * lane (the dashboard's row and its building): `checking` while ADE reads its
 * work, `deleting` once the computer is going, `deleted` once it is gone (kept
 * a short while, so the row leaves at once instead of waiting for the next
 * read of the list). Nothing polls; each delete sets and clears its own entry.
 */
export type CloudLaneDeletePhase = "checking" | "deleting" | "deleted";

let deletes: ReadonlyMap<string, CloudLaneDeletePhase> = new Map();
const deleteListeners = new Set<() => void>();
/** A deleted computer's entry stays this long; the list has dropped it long before. */
const DELETED_KEEP_MS = 60_000;

function setDeletePhase(instanceId: string, phase: CloudLaneDeletePhase | null): void {
  if ((deletes.get(instanceId) ?? null) === phase) return;
  const next = new Map(deletes);
  if (phase) next.set(instanceId, phase);
  else next.delete(instanceId);
  deletes = next;
  for (const listener of deleteListeners) listener();
  if (phase === "deleted") {
    window.setTimeout(() => {
      if (deletes.get(instanceId) === "deleted") setDeletePhase(instanceId, null);
    }, DELETED_KEEP_MS);
  }
}

function subscribeDeletes(listener: () => void): () => void {
  deleteListeners.add(listener);
  return () => {
    deleteListeners.delete(listener);
  };
}
const readDeletes = () => deletes;

/** Every cloud lane delete under way (or just done) in this window, by computer. */
export function useCloudLaneDeletes(): ReadonlyMap<string, CloudLaneDeletePhase> {
  return useSyncExternalStore(subscribeDeletes, readDeletes, readDeletes);
}

/** Drops the progress toast, never a result that already replaced it. */
function dismissProgressToast(toastId: string): void {
  if (getToasts().some((toast) => toast.id === toastId && toast.busy)) dismissToast(toastId);
}

/**
 * How long a failure (or a "do this next") at the end of a lane's delete,
 * free or push stays: until the person closes it. Those run for minutes, so
 * the person has often looked away by the time it ends; a timed toast would
 * go before anyone read it.
 */
export const CLOUD_LANE_JOB_RESULT_MS = 0;

/**
 * Delete a cloud lane: the lane, its computer and its saved chats go
 * together. It is direct, with one exception: when the computer holds work
 * that isn't on GitHub (or ADE couldn't check), it warns first, with "Push all
 * work to GitHub" and "Delete anyway", and ADE saves a copy of that work first
 * (Settings › Recently deleted, 30 days). `keepChats` keeps the saved chats on
 * ADE Cloud to read later; the confirm that `askFirst` shows offers it too.
 * A computer a chat borrowed holds no lane and no chats: its one question says
 * what goes, and nothing is checked.
 *
 * One flow with feedback from the click: on an awake computer the work check
 * starts at once, and the question (`askFirst`) shows at the same moment
 * instead of after the check. On a resting computer the check reads saved
 * backups without waking it (and only wakes when the person explicitly clicks
 * "Wake & check"). One progress toast ("Deleting fix-login…") then turns into the
 * result, and the lane's row says where the delete is (`useCloudLaneDeletes`).
 *
 * Every place that deletes a cloud lane calls this: the dashboard, the Lanes
 * tab, the lane menus on the Work and PRs tabs. Account level, by ADE Cloud
 * id (no pin), through this app's main process.
 *
 * `askFirst`: the caller has no confirm of its own (the dashboard), so a
 * clean lane still gets one plain question. A lane menu already asked.
 *
 * Resolves true when the lane was deleted.
 */
export async function deleteCloudLaneWithCheck(input: CloudLaneDeleteOptions & {
  instanceId: string;
  laneName: string;
  askFirst: boolean;
  /** Runs after a delete that worked (a list refresh, a selection clear). */
  onDeleted?: () => void;
}): Promise<boolean> {
  const { instanceId, laneName } = input;
  const toastId = `cloud-lane-delete:${instanceId}`;
  const fail = (error: unknown) => {
    showToast({
      id: toastId,
      tone: "error",
      title: `Couldn't delete ${laneName}`,
      message: ipcErrorMessage(error) || `${ADE_CLOUD_NAME} didn't answer. Try again in a moment.`,
      durationMs: CLOUD_LANE_JOB_RESULT_MS,
      replayMask: { title: true },
    });
    return false;
  };
  // An older preload can't delete a lane's computer: say so before any dialog.
  if (!cloudLaneLifeAvailable()) return fail(new Error(CLOUD_LANE_LIFE_UNAVAILABLE));
  // A second click while one runs: the first one's toast and row already say where it is.
  const phase = deletes.get(instanceId);
  if (phase === "checking" || phase === "deleting") return false;

  const progress = (message: string) => showToast({
    id: toastId,
    tone: "info",
    busy: true,
    title: `Deleting ${laneName}`,
    message,
    durationMs: 0,
    dismissible: false,
    replayMask: { title: true },
  });
  const readWork = (wake = false): Promise<CloudLaneWorkState> => cloudLaneWorkState(instanceId, wake ? { wake: true } : undefined).catch((error: unknown) => {
    // The check itself failed: warn as if there were work, never delete blind.
    console.warn("[cloud] checking a lane's work before its delete failed", error);
    return { unpushed: null, unpushedLanes: [], message: ipcErrorMessage(error) || null };
  });

  let deleted = false;
  let keepChats = input.keepChats === true;
  /** The rest the last check read the work from: the delete goes only while the computer still rests from it. */
  let restedAt: number | undefined;
  /** There is, or may be, work that only the lane has: a copy is saved before it goes. A rest already saved it. */
  let saveFirst = false;
  try {
    setDeletePhase(instanceId, "checking");
    // On an awake computer the check runs while the question is up, so a yes
    // rarely waits on it. On a resting computer it runs after the yes and reads
    // saved backups without waking unless the person clicks "Wake & check".
    const laneComputer = adeCloudLaneComputersNow().find((computer) => computer.instanceId === instanceId) ?? null;
    const awake = laneComputer?.state === "running";
    const borrowed = adeCloudRunnersNow().find((computer) => computer.instanceId === instanceId);
    let checking: Promise<CloudLaneWorkState> | null = !borrowed && (awake || !input.askFirst) ? readWork() : null;
    // The account named the computer with no lane on it: the words and the chats' choice are about the computer alone.
    const noLane = !laneComputer && adeCloudCloudComputersNow().some((computer) => computer.instanceId === instanceId && !computer.hasLane);
    // The chats that moved took what they borrowed with them, and the others stay.
    const runnerWarning = input.onlyChats ? null : borrowedRunnersWarningForCloudInstances([instanceId]);
    const unnamed = borrowed && laneName === borrowedComputerName(null, borrowed.os);
    if (input.askFirst) {
      const { confirmed, checked } = await checkboxConfirmDialog({
        title: `Delete ${unnamed ? `this ${borrowedComputerNoun(borrowed.os)}` : laneName}?`,
        message: (choices) => (borrowed
          ? BORROWED_COMPUTER_GOES
          : borrowedLead(
            choices.keepChats ? null : runnerWarning,
            noLane
              ? `${BRAND.NAME} deletes the computer${choices.keepChats ? ". Its chats stay in Work." : " and its chats."} If any work on it isn't on GitHub, ${BRAND.NAME} asks again first.`
              : `${BRAND.NAME} deletes the lane${choices.keepChats ? " and its computer. Its chats stay in Work." : ", its computer and its chats."} If any of its work isn't on GitHub, ${BRAND.NAME} asks again first.`,
          )),
        icon: <CloudMark size={16} brand />,
        confirmLabel: noLane ? "Delete computer" : "Delete lane",
        destructive: true,
        checkboxes: borrowed ? [] : [{ key: "keepChats", label: <KeepChatsWords borrowed={runnerWarning !== null} />, defaultChecked: keepChats }],
      });
      if (!confirmed) return false;
      keepChats = checked.keepChats === true;
    }

    while (!borrowed) {
      progress("Checking for work that isn't on GitHub…");
      checking ??= readWork();
      const work = await checking;
      restedAt = work.restedAt;
      saveFirst = false;
      if (work.unpushed === false) break;
      // Only a lane has the undo: a computer with none keeps no copy.
      const undo = !noLane && await cloudLaneUndoKept();
      saveFirst = undo && work.restedAt == null;
      dismissToast(toastId);
      let pushFirst = false;
      let wakeToCheck = false;
      const confirmed = await confirmDialog({
        title: work.unpushed ? `${laneName} has work that isn't on GitHub` : `${BRAND.NAME} couldn't check ${laneName} for unpushed work`,
        message: borrowedLead(
          keepChats ? null : runnerWarning,
          work.unpushed
            ? `${undo ? `If you delete it, ${BRAND.NAME} keeps a copy of this work for 30 days in Settings, under Recently deleted.` : "Deleting it deletes this work too."}${work.macAtRest ? "" : " Or push it to GitHub first."}`
            : `${work.message ? `${work.message} ` : ""}${undo ? `If you delete it, ${BRAND.NAME} saves a copy of its work first and keeps it for 30 days.` : "Work that isn't on GitHub goes with it."}`,
        ),
        icon: <CloudMark size={16} brand />,
        tone: "warning",
        size: "md",
        confirmLabel: "Delete anyway",
        destructive: true,
        children: ({ dismiss }) => (
          <div className="adecl-delete-body">
            {work.unpushedLanes.length ? <UnpushedList lanes={work.unpushedLanes} /> : null}
            {/* The work ADE Cloud saved at its last rest: a download with no wake, also at 0 hours. */}
            {laneComputer ? <CloudLaneSavedWork laneId={laneComputer.laneId} laneName={laneName} /> : null}
            {work.canWakeToCheck ? (
              <>
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  onClick={() => {
                    wakeToCheck = true;
                    dismiss();
                  }}
                >
                  <CloudArrowUp size={13} />
                  Wake &amp; check
                </button>
                <p className="adecl-delete-note">Wake this computer to check for unpushed git work before deleting.</p>
              </>
            ) : work.macAtRest ? null : (
              <>
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  onClick={() => {
                    pushFirst = true;
                    dismiss();
                  }}
                >
                  <CloudArrowUp size={13} />
                  Push all work to GitHub
                </button>
                <p className="adecl-delete-note">{BRAND.NAME} pushes every lane&apos;s work on this computer, then deletes the lane.</p>
              </>
            )}
          </div>
        ),
      });
      if (wakeToCheck) {
        progress("Waking computer to check for unpushed work…");
        await noteCloudPersonStart(instanceId);
        checking = readWork(true);
        continue;
      }
      if (!pushFirst) {
        if (!confirmed) return false;
        break;
      }
      progress("Pushing its work to GitHub…");
      try {
        await pushCloudLaneWork(instanceId);
      } catch (error) {
        showToast({
          id: toastId,
          tone: "error",
          title: `Kept ${laneName}`,
          message: `${ipcErrorMessage(error) || `${BRAND.NAME} couldn't push the work.`} The lane and its computer stay.`,
          durationMs: CLOUD_LANE_JOB_RESULT_MS,
          replayMask: { title: true },
        });
        return false;
      }
      // Pushed: check once more, so nothing new since slips through.
      checking = readWork();
    }

    setDeletePhase(instanceId, "deleting");
    progress(saveFirst ? "Saving a copy of its work…" : "Deleting its computer…");
    const remove = (save: boolean) => deleteCloudLane(instanceId, {
      skipCheck: true,
      keepChats,
      ...(input.onlyChats ? { onlyChats: input.onlyChats } : {}),
      ...(restedAt != null ? { onlyIfRestedAt: restedAt } : {}),
      ...(save ? { saveFirst: true } : {}),
    });
    let done = await remove(saveFirst);
    if (!done.ok && done.notSaved) {
      dismissToast(toastId);
      const anyway = await confirmDialog({
        title: `${BRAND.NAME} couldn't save a copy of ${laneName}`,
        message: `${done.message} If you delete it now, work that isn't on GitHub is gone.`,
        icon: <CloudMark size={16} brand />,
        tone: "warning",
        confirmLabel: "Delete without a copy",
        destructive: true,
      });
      if (!anyway) return false;
      saveFirst = false;
      progress("Deleting its computer…");
      done = await remove(false);
    }
    if (!done.ok && done.retryLater) {
      // Nothing broke (a Mac still saving its drive): a plain notice to try again, no report.
      showToast({ id: toastId, tone: "info", title: `${laneName} isn't deleted yet`, message: done.message, durationMs: CLOUD_LANE_JOB_RESULT_MS, replayMask: { title: true } });
      return false;
    }
    if (!done.ok) return fail(new Error(done.message));
    deleted = true;
    setDeletePhase(instanceId, "deleted");
    const chatsKept = done.chatsKept && !borrowed;
    showToast({
      id: toastId,
      tone: chatsKept && !keepChats ? "warning" : "success",
      title: `Deleted ${laneName}`,
      message: keepChats
        ? `${noLane ? "The computer is" : "The lane and its computer are"} gone. Its chats stay in Work to read.`
        : chatsKept
          ? `${noLane ? "The computer is" : "The lane and its computer are"} gone. ${BRAND.NAME} couldn't delete all its chats; remove the rest in Work.`
        : input.onlyChats
          ? `Its computer is gone. The chats that moved are off ${BRAND.CLOUD_NAME}; any others stay in Work to read.`
          : borrowed
            ? "The chat that borrowed it stays."
            : noLane
              ? "The computer and its chats are gone."
              : "The lane, its computer and its chats are gone.",
      durationMs: chatsKept && !keepChats ? CLOUD_LANE_JOB_RESULT_MS : undefined,
      replayMask: { title: true },
    });
    // Its chats went, or move to the lanes without a computer: the list says so now, not after its 30 s wait.
    requestCloudSavedChatsRead();
    readBorrowedComputersAgain();
    input.onDeleted?.();
    return true;
  } catch (error) {
    return fail(error);
  } finally {
    if (!deleted) {
      setDeletePhase(instanceId, null);
      dismissProgressToast(toastId);
    }
  }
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
 * The lane hosts' (Lanes tab, Work and PRs lane menus) view of ADE Cloud lanes:
 * whether a lane lives on its own ADE Cloud computer, and its delete. It
 * follows the lane computer index, so a component re-renders as reads arrive.
 */
export function useCloudLaneDelete() {
  const { computers } = useAdeCloudLaneComputers();
  return useMemo(() => {
    const computerOf = (pin: OpenProjectBinding | null | undefined, laneId: string) => cloudLaneComputerOfLane(pin, laneId, computers);
    return {
      computerOf,
      isCloudLane: (pin: OpenProjectBinding | null | undefined, laneId: string): boolean => computerOf(pin, laneId) != null,
      /**
       * Starts the cloud delete (warned only when work isn't on GitHub) when the
       * lane is an ADE Cloud lane, then re-reads `machineId`'s lanes. False for
       * any other lane, which the caller deletes the usual way.
       */
      deleteIfCloudLane: (input: CloudLaneDeleteOptions & {
        pin: OpenProjectBinding | null | undefined;
        laneId: string;
        laneName: string;
        machineId: string | null;
        onDeleted?: () => void;
      }): boolean => {
        const cloudLane = computerOf(input.pin, input.laneId);
        if (!cloudLane) return false;
        void deleteCloudLaneWithCheck({
          instanceId: cloudLane.instanceId,
          laneName: input.laneName,
          askFirst: false,
          keepChats: input.keepChats,
          onDeleted: () => {
            if (input.machineId) requestCrossMachineLanesForMachine(input.machineId);
            input.onDeleted?.();
          },
        });
        return true;
      },
    };
  }, [computers]);
}

/** "Keep its chats": off by default, so a deleted lane leaves nothing behind. `borrowed`: its chats borrowed a computer, which stays with them. */
export function KeepChatsCheckbox({ checked, disabled, borrowed, onChange }: { checked: boolean; disabled?: boolean; borrowed?: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="adecl-keep-chats">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <KeepChatsWords borrowed={borrowed} />
    </label>
  );
}

function KeepChatsWords({ borrowed }: { borrowed?: boolean }) {
  return (
    <span className="adecl-keep-chats-words">
      Keep its chats to read later
      <span className="adecl-muted">They stay in Work under the lanes without a computer.{borrowed ? " What they borrowed isn't deleted then." : ""}</span>
    </span>
  );
}

/** A computer can hold many branches that no lane names, so the list says how many there are and names the first. */
const UNPUSHED_SHOWN = 8;

function UnpushedList({ lanes }: { lanes: readonly CloudLaneWorkLane[] }) {
  const more = lanes.length - UNPUSHED_SHOWN;
  return (
    <ul className="adecl-unpushed">
      {lanes.slice(0, UNPUSHED_SHOWN).map((lane) => (
        <li key={lane.laneId}>
          <span>{cloudWorkLine(lane)}{lane.state === "failed" && (lane.dirty || (lane.ahead > 0 && lane.reason !== "github_unreachable")) ? ", the last push failed" : ""}</span>
        </li>
      ))}
      {more > 0 ? <li><span>and {more} more ({lanes.length} in all)</span></li> : null}
    </ul>
  );
}

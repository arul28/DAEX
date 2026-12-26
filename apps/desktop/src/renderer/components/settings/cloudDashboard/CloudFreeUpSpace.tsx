import { useMemo, useState } from "react";
import { cloudAccountComputers, formatCloudGb, type CloudAccountState } from "../../../../shared/adeCloud";
import { ipcErrorMessage } from "../../../lib/format";
import { showToast } from "../../app/toast/toastStore";
import { CloudMark, CloudSizeIcon } from "../../remoteTargets/cloudBrand";
import { Dialog, confirmDialog } from "../../ui/dialog";
import { cleanupOrder, lastRunText, reportedPrOf, type DashLane } from "./cloudDashboardModel";
import { CLOUD_LANE_LIFE_UNAVAILABLE, cloudLaneLifeAvailable, cloudLaneWorkState, deleteCloudLane, freeCloudLane } from "../../cloudLane/cloudLaneActions";
import { CLOUD_LANE_JOB_RESULT_MS } from "../../cloudLane/deleteCloudLane";
import { BORROWED_COMPUTERS_GO, BORROWED_COMPUTER_GOES, borrowedLead } from "../../cloudLane/borrowedLead";
import { borrowedRunnersWarningForCloudInstances } from "../../cloudLane/cloudRunnerDeleteNotice";
import { refreshCloudLanesWithoutComputer } from "../../cloudLane/cloudLaneStores";
import { BRAND } from "../../../../shared/brand";
import { laneDisplayName } from "../../../../shared/laneDisplayName";

type Choice = "keep" | "free" | "delete";

/** "3 of 3 cloud computers in use. ": the plan's computers, asleep or not. */
function computersLine(account: CloudAccountState): string {
  const computers = cloudAccountComputers(account);
  return `${computers.total} of ${computers.limit} cloud computers in use. `;
}

/**
 * "Free up space": the cloud lanes biggest first, then the longest unused, one
 * line each with what its computer last said about its work. What the two
 * choices do is said once, above the list. The person picks per lane; DAEX
 * deletes nothing they did not pick, and asks again before a delete that
 * isn't marked safe. No plan limits disk: the sheet frees
 * computers (each counts toward the plan's computers) and the disk on them.
 */
export function CloudFreeUpSpace({
  account,
  lanes,
  now,
  onClose,
  onDone,
}: {
  account: CloudAccountState;
  lanes: readonly DashLane[];
  now: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const ordered = useMemo(() => cleanupOrder(lanes), [lanes]);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [busy, setBusy] = useState(false);
  const canAct = cloudLaneLifeAvailable();
  const picked = ordered.filter((lane) => (choices[lane.key] ?? "keep") !== "keep");
  const freedGb = picked.reduce((total, lane) => total + lane.diskGb, 0);

  const apply = async () => {
    setBusy(true);
    // Each lane to delete is checked on its computer first: a delete warns only when work isn't on GitHub.
    const deletes = picked.filter((lane) => choices[lane.key] === "delete" && lane.instanceId);
    // One a chat borrowed holds no lane to check: the question says that what is only on it goes.
    const borrowed = deletes.filter((lane) => lane.machine?.runnerChatId);
    const checks = await Promise.all(deletes.filter((lane) => !borrowed.includes(lane)).map(async (lane) => {
      // Unknown warns like unpushed: a delete never assumes the work is safe.
      const state = await cloudLaneWorkState(lane.instanceId!).catch((error: unknown) => {
        console.warn("[cloud] lane work check failed", error instanceof Error ? error.message : String(error));
        return null;
      });
      return { lane, unpushed: state?.unpushed ?? null };
    }));
    const risky = checks.filter((check) => check.unpushed !== false).map((check) => check.lane);
    const runnerWarning = borrowedRunnersWarningForCloudInstances(deletes.map((lane) => lane.instanceId));
    // A computer with no lane has no lane to delete or to keep.
    const noun = deletes.some((lane) => lane.noLane) ? "computer" : "lane";
    const keepsWork = risky.some((lane) => !lane.noLane)
      ? ` To keep the work, pick "Keep the lane, free its computer" instead: ${BRAND.NAME} pushes it first and keeps its chats.`
      : "";
    const borrowedToo = borrowed.length ? ` Anything saved only on ${borrowed.map(laneDisplayName).join(", ")} is gone too.` : "";
    if (risky.length) {
      setBusy(false);
      const ok = await confirmDialog({
        title: risky.length === 1 ? `${laneDisplayName(risky[0]!)} has work that isn't on GitHub` : `${risky.length} ${noun}s have work that isn't on GitHub`,
        message: borrowedLead(
          runnerWarning,
          `${risky.map(laneDisplayName).join(", ")}: ${BRAND.NAME} found unpushed work, or couldn't check. Deleting loses it.${keepsWork}${borrowedToo}`,
        ),
        confirmLabel: "Delete anyway",
        destructive: true,
      });
      if (!ok) return;
      setBusy(true);
    } else if (runnerWarning || borrowed.length) {
      setBusy(false);
      // What a chat borrowed has no lane or chats of its own to go.
      const own = deletes.filter((lane) => !borrowed.includes(lane));
      const [its, computers] = own.length === 1 ? ["its", "computer"] : ["their", "computers"];
      const goes = own.some((lane) => lane.noLane)
        ? `The ${computers}${own.some((lane) => !lane.noLane) ? ", their lanes" : ""} and ${its} chats go.`
        : `The ${own.length === 1 ? "lane" : "lanes"}, ${its} ${computers} and ${its} chats go.`;
      const question = own.length ? borrowedLead(runnerWarning, `${goes}${borrowedToo}`) : borrowed.length === 1 ? BORROWED_COMPUTER_GOES : BORROWED_COMPUTERS_GO;
      const ok = await confirmDialog({
        title: deletes.length === 1 ? `Delete ${laneDisplayName(deletes[0]!)}?` : `Delete ${deletes.length} ${noun}s?`,
        message: question,
        confirmLabel: deletes.length === 1 ? `Delete ${noun}` : `Delete ${deletes.length} ${noun}s`,
        destructive: true,
      });
      if (!ok) return;
      setBusy(true);
    }
    const failed: string[] = [];
    const chatsLeft: string[] = [];
    for (const lane of picked) {
      if (!lane.instanceId) continue;
      try {
        const done = choices[lane.key] === "delete"
          ? await deleteCloudLane(lane.instanceId, { skipCheck: true })
          : await freeCloudLane(lane.instanceId);
        if (!done.ok) failed.push(`${laneDisplayName(lane)}: ${done.message}`);
        else if ("chatsKept" in done && done.chatsKept && !borrowed.includes(lane)) chatsLeft.push(laneDisplayName(lane));
      } catch (error) {
        failed.push(`${laneDisplayName(lane)}: ${ipcErrorMessage(error) || "no answer"}`);
      }
    }
    setBusy(false);
    onDone();
    refreshCloudLanesWithoutComputer();
    if (failed.length) {
      showToast({ tone: "error", title: "Some lanes kept their computer", message: failed.join(" "), durationMs: CLOUD_LANE_JOB_RESULT_MS });
      return;
    }
    showToast(chatsLeft.length
      ? { tone: "warning", title: `Freed ${formatCloudGb(freedGb)}`, message: `${BRAND.NAME} couldn't delete all the chats of ${chatsLeft.join(", ")}. Remove the rest in Work.`, durationMs: CLOUD_LANE_JOB_RESULT_MS }
      : { tone: "success", title: `Freed ${formatCloudGb(freedGb)}`, message: "The dashboard shows what's left." });
    onClose();
  };

  return (
    <Dialog
      open
      placement="right"
      width={560}
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      dismissible={!busy}
      title="Free up space"
      description={`${computersLine(account)}The biggest lanes come first.`}
      footerStart={<span className="adecd-sheet-total">{picked.length ? `Frees ${formatCloudGb(freedGb)}` : "Pick what to free"}</span>}
      actions={[
        { label: busy ? "Working…" : "Free up space", onClick: () => void apply(), disabled: busy || !picked.length || !canAct, variant: "solid" },
        { label: "Cancel", onClick: onClose, disabled: busy },
      ]}
    >
      {!canAct ? <p className="adecd-error">{CLOUD_LANE_LIFE_UNAVAILABLE}</p> : null}
      <dl className="adecd-free-key">
        <div><dt>Free</dt><dd>The lane and its chats stay. {BRAND.NAME} pushes its work, then removes the computer. Your next message makes a new one.</dd></div>
        <div><dt>Delete</dt><dd>The lane, its computer and its chats go.</dd></div>
      </dl>
      <ul className="adecd-free">
        {ordered.map((lane) => {
          const choice = choices[lane.key] ?? "keep";
          const name = laneDisplayName(lane);
          const work = workWords(lane);
          const options: ReadonlyArray<[Choice, string]> = lane.noLane ? [["keep", "Keep"], ["delete", "Delete"]] : [["keep", "Keep"], ["free", "Free"], ["delete", "Delete"]];
          return (
            <li key={lane.key}>
              {lane.tier ? <CloudSizeIcon tier={lane.tier.id} size={14} /> : <CloudMark size={14} />}
              <div>
                <b title={name}>{name}</b>
                <small>{work ? <span data-tone={lane.safe ? "ok" : undefined}>{work}. </span> : null}{lastRunText(lane, now)}</small>
              </div>
              <span className="kit-num">{formatCloudGb(lane.diskGb)}</span>
              <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label={`What to do with ${name}`}>
                {options.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={choice === value}
                    data-tone={value === "delete" ? "crit" : undefined}
                    disabled={busy}
                    onClick={() => setChoices((current) => ({ ...current, [lane.key]: value }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
      {!ordered.length ? <p className="adecd-empty">No cloud lanes hold disk now.</p> : null}
    </Dialog>
  );
}

/** What its computer last said about its work; nothing for one that holds no lane. */
function workWords(lane: DashLane): string | null {
  if (lane.noLane) return null;
  if (lane.safe) return "Safe to delete";
  if (!lane.work) return "Work not checked yet";
  if (lane.work.unpushed) return "Has work that isn't on GitHub";
  const reported = reportedPrOf(lane.work, lane.machine?.lane?.laneId);
  const state = reported === undefined ? lane.work.prState ?? null : reported?.state ?? null;
  return state ? `Pull request ${state}` : "No pull request";
}

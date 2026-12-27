import { useMemo, useState, type ReactNode } from "react";
import { Check, Question, X } from "@phosphor-icons/react";
import { cloudAccountComputers, formatCloudGb, type CloudAccountState } from "../../../../shared/adeCloud";
import { ipcErrorMessage } from "../../../lib/format";
import { showToast } from "../../app/toast/toastStore";
import { CloudMark, CloudSizeIcon } from "../../remoteTargets/cloudBrand";
import { Dialog } from "../../ui/dialog";
import { cleanupOrder, lastRunText, reportedPrOf, type DashLane } from "./cloudDashboardModel";
import { CLOUD_LANE_LIFE_UNAVAILABLE, cloudLaneLifeAvailable, freeCloudLane } from "../../cloudLane/cloudLaneActions";
import { CLOUD_LANE_JOB_RESULT_MS } from "../../cloudLane/deleteCloudLane";
import { BORROWED_COMPUTER_GOES } from "../../cloudLane/borrowedLead";
import { openLaneDelete } from "../../lanes/laneDelete/LaneDeleteDialog";
import { cloudLaneDeleteTarget } from "../../lanes/laneDelete/laneDeleteTargets";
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
 * "Free up space": the cloud lanes biggest first, then the longest unused,
 * each with what its computer last said about its work (Safe to delete:
 * pull request merged, nothing unpushed). The person picks per lane; ADE
 * deletes nothing they did not pick, and a delete asks in the one delete
 * window (`openLaneDelete`). No plan limits disk: the sheet frees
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
    const deletes = picked.filter((lane) => choices[lane.key] === "delete" && lane.instanceId);
    const frees = picked.filter((lane) => choices[lane.key] === "free" && lane.instanceId);
    // The one delete window checks each lane, asks, deletes and says how it went.
    const deleted = deletes.length
      ? await openLaneDelete({ targets: deletes.map((lane) => cloudLaneDeleteTarget({ instanceId: lane.instanceId!, laneName: laneDisplayName(lane) })) })
      : [];
    if (!deleted) {
      setBusy(false);
      return;
    }
    const failed: string[] = [];
    for (const lane of frees) {
      try {
        const done = await freeCloudLane(lane.instanceId!);
        if (!done.ok) failed.push(`${laneDisplayName(lane)}: ${done.message}`);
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
    if (frees.length) {
      const gb = frees.reduce((total, lane) => total + lane.diskGb, 0);
      showToast({ tone: "success", title: `Freed ${formatCloudGb(gb)}`, message: "The dashboard shows what's left." });
    }
    if (deleted.every((outcome) => outcome.deleted)) onClose();
  };

  return (
    <Dialog
      open
      placement="right"
      width={440}
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      dismissible={!busy}
      title="Free up space"
      description={`${computersLine(account)}Biggest lanes first.`}
      footerStart={<span className="adecd-sheet-total">{picked.length ? `Frees ${formatCloudGb(freedGb)}` : "Pick what to free"}</span>}
      actions={[
        { label: busy ? "Working…" : "Free up space", onClick: () => void apply(), disabled: busy || !picked.length || !canAct, variant: "solid" },
        { label: "Cancel", onClick: onClose, disabled: busy },
      ]}
    >
      {!canAct ? <p className="adecd-error">{CLOUD_LANE_LIFE_UNAVAILABLE}</p> : null}
      <div className="adecd-free">
        {ordered.map((lane) => {
          const choice = choices[lane.key] ?? "keep";
          const reported = reportedPrOf(lane.work, lane.machine?.lane?.laneId);
          const prState = reported === undefined ? lane.work?.prState ?? null : reported?.state ?? null;
          const set = (next: Choice) => setChoices((current) => ({ ...current, [lane.key]: next }));
          return (
            <div key={lane.key} className="kit-panel adecd-fl" data-safe={lane.safe ? "1" : "0"}>
              <div className="adecd-fl-top">
                {lane.tier ? <CloudSizeIcon tier={lane.tier.id} size={16} /> : <CloudMark size={16} brand />}
                <b>{laneDisplayName(lane)}</b>
                <span className="kit-num">{formatCloudGb(lane.diskGb)}</span>
                <span className="adecd-grow" />
                {lane.safe ? <span className="kit-tag" data-tone="ok">Safe to delete</span> : null}
                {lane.old ? <span className="kit-tag" data-tone="warn">Not used for a long time</span> : null}
              </div>
              <div className="adecd-fl-meta">{lastRunText(lane, now)}</div>
              {/* One a chat borrowed holds no lane: there is no work to say anything about. */}
              {lane.machine?.runnerChatId ? null : (
                <div className="adecd-fl-safe">
                  {lane.work ? (
                    <>
                      <Mark state={prState === "merged"} yes="Pull request merged" no={prState ? `Pull request ${prState}` : "No pull request"} />
                      <Mark state={!lane.work.unpushed} yes="Nothing unpushed" no="Has unpushed work" />
                    </>
                  ) : (
                    <Mark state={null} yes="" no="" />
                  )}
                </div>
              )}
              <div className="adecd-fl-choices" role="radiogroup" aria-label={`What to do with ${laneDisplayName(lane)}`}>
                <ChoiceButton on={choice === "keep"} onPick={() => set("keep")} title="Keep it" hint="Nothing changes." />
                {lane.noLane ? null : (
                  <ChoiceButton on={choice === "free"} onPick={() => set("free")} title="Keep the lane, free its computer" hint={`${BRAND.NAME} pushes the work, then removes the computer. The next message makes a fresh one.`} />
                )}
                <ChoiceButton
                  on={choice === "delete"}
                  onPick={() => set("delete")}
                  title={lane.noLane ? "Delete the computer" : "Delete the lane"}
                  hint={lane.machine?.runnerChatId ? BORROWED_COMPUTER_GOES : lane.noLane ? "The computer and its chats go." : "The lane, its computer and its chats go."}
                  tone="crit"
                />
              </div>
            </div>
          );
        })}
        {!ordered.length ? <p className="adecd-empty">No cloud lanes hold disk now.</p> : null}
      </div>
    </Dialog>
  );
}

function Mark({ state, yes, no }: { state: boolean | null; yes: string; no: string }) {
  if (state == null) return <span className="adecd-mark" data-state="unknown"><Question size={11} />Work not checked yet: the computer reports it the next time it goes idle</span>;
  return state
    ? <span className="adecd-mark" data-state="yes"><Check size={11} weight="bold" />{yes}</span>
    : <span className="adecd-mark" data-state="no"><X size={11} weight="bold" />{no}</span>;
}

function ChoiceButton({ on, onPick, title, hint, tone }: { on: boolean; onPick: () => void; title: string; hint: ReactNode; tone?: "crit" }) {
  return (
    <button type="button" role="radio" aria-checked={on} className="adecd-choice" data-tone={tone} onClick={onPick}>
      <span className="adecd-radio" aria-hidden="true" />
      <span><b>{title}</b><small>{hint}</small></span>
    </button>
  );
}

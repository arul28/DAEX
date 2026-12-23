import { useEffect, useRef } from "react";
import { SpinnerGap } from "@phosphor-icons/react";
import { Dialog } from "../ui/dialog";
import { copyJobKey, startCopyJob, useCopyJobs, watchCopyJobs } from "./projectCopyJobs";
import type { CopyOpenTarget } from "./projectCopies";
import { PlannedDestination } from "./CopyDestinationRow";
import { copyDestinationOf } from "./copyDestination";
import { useDestination, type CopyPlanState } from "./useCopyPlan";
import "./projectFlow.css";

export type CloneDialogMachine = {
  /** The job's machine id (a remote target id, or this computer's id). */
  machineId: string;
  name: string;
  /** Null for this computer. Every call of the clone goes to this target. */
  targetId: string | null;
};

/** Whether the plan names one folder, so the copy can start. */
function copyPlanReady(plan: CopyPlanState): boolean {
  return Boolean(plan.planId)
    && plan.placement !== "blocked"
    && (plan.placement !== "choose" || plan.chosenMatch != null);
}

/**
 * Where a project goes on one computer, on the same glass as Add a project.
 * It only draws a plan: `CloneToMachineDialog` copies with it, and the
 * composer asks with it when a send has to copy the project first.
 */
export function CopyDestinationDialog({
  open,
  machine,
  repoName,
  plan,
  note,
  /** Words of the main button for a folder that is already there. */
  useLabel,
  copyLabel,
  busy = false,
  failure = null,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  machine: Pick<CloneDialogMachine, "name" | "targetId">;
  repoName: string;
  plan: CopyPlanState;
  note?: string | null;
  useLabel: string;
  copyLabel: string;
  busy?: boolean;
  failure?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const primaryRef = useRef<HTMLButtonElement>(null);
  const ready = copyPlanReady(plan);
  const uses = plan.placement === "found" || plan.placement === "choose" || plan.placement === "registered";
  // The panel holds the focus until the folder is known, so the close button never opens with a ring.
  useEffect(() => {
    if (open && ready && document.activeElement?.contains(primaryRef.current)) primaryRef.current?.focus();
  }, [open, ready]);
  return (
    <Dialog
      open={open}
      title={plan.placement === "choose"
        ? `Choose the folder on ${machine.name}`
        : uses ? `Use the folder on ${machine.name}` : `Copy ${repoName} to ${machine.name}`}
      description={note ?? undefined}
      size="md"
      width={460}
      material="none"
      panelClassName="ade-project-panel ade-project-flow ade-project-compact"
      preventAutoFocus
      onOpenChange={(next) => { if (!next) onCancel(); }}
      footer={(
        <div className="ade-project-actions">
          <button type="button" className="kit-btn" onClick={onCancel}>Cancel</button>
          <button
            ref={primaryRef}
            type="button"
            className="kit-btn ade-project-primary"
            disabled={!ready || busy}
            aria-busy={busy}
            onClick={onConfirm}
          >
            {busy ? <SpinnerGap size={14} weight="bold" className="motion-safe:animate-spin" aria-hidden /> : null}
            {busy ? "Copying..." : failure ? "Retry" : uses ? useLabel : copyLabel}
          </button>
        </div>
      )}
    >
      <PlannedDestination plan={plan} machineName={machine.name} targetId={machine.targetId} disabled={busy} />
      {failure ? <p className="ade-project-error mt-3" role="alert">{failure}</p> : null}
    </Dialog>
  );
}

export function CloneToMachineDialog({
  open,
  machine,
  repoKey,
  url,
  repoName,
  confirmLabel = "Copy project",
  onCancel,
  onReady,
}: {
  open: boolean;
  machine: CloneDialogMachine;
  repoKey: string;
  url: string;
  repoName: string;
  confirmLabel?: string;
  onCancel: () => void;
  /** The copy is there. */
  onReady: (target: CopyOpenTarget) => void;
}) {
  const plan = useDestination({ enabled: open, accountProjectId: null, origin: url, projectName: repoName,
    machineKey: machine.machineId, targetId: machine.targetId });
  const active = useRef(false);
  useEffect(() => {
    active.current = open;
    const stop = open ? watchCopyJobs(repoKey) : undefined;
    return () => { active.current = false; stop?.(); };
  }, [open, repoKey, machine.machineId]);
  const job = useCopyJobs(repoKey).find((entry) => entry.key === copyJobKey(repoKey, machine.machineId));
  const busy = job?.status === "cloning";
  const start = () => {
    if (!plan.planId || busy) return;
    if (plan.expiresAt != null && Date.now() >= plan.expiresAt) {
      plan.refresh();
      return;
    }
    startCopyJob({
      repoKey,
      url,
      name: repoName,
      parentDir: plan.parentOverride,
      planId: plan.planId,
      planExpiresAt: plan.expiresAt,
      request: plan.request,
      destination: copyDestinationOf(plan, plan.chosenMatch),
      chosenMatch: plan.chosenMatch ?? null,
      displayName: repoName,
      machine,
    }, (result) => {
      if (!active.current) return;
      active.current = false;
      onReady(result);
    });
  };
  return (
    <CopyDestinationDialog
      open={open}
      machine={machine}
      repoName={repoName}
      plan={plan}
      note="This includes pushed changes. Other folders stay where they are."
      useLabel="Use folder"
      copyLabel={confirmLabel}
      busy={busy}
      failure={job?.failure?.reason ?? null}
      onCancel={onCancel}
      onConfirm={start}
    />
  );
}

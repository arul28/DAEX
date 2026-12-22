import { useEffect, useRef } from "react";
import { Dialog } from "../ui/dialog";
import { copyJobKey, startCopyJob, useCopyJobs, watchCopyJobs } from "./projectCopyJobs";
import type { CopyOpenTarget } from "./projectCopies";
import { PlannedDestination } from "./CopyDestinationRow";
import { useDestination } from "./useCopyPlan";

export type CloneDialogMachine = {
  /** The job's machine id (a remote target id, or this computer's id). */
  machineId: string;
  name: string;
  /** Null for this computer. Every call of the clone goes to this target. */
  targetId: string | null;
};

export function CloneToMachineDialog({
  open,
  machine,
  repoKey,
  url,
  repoName,
  confirmLabel = "Copy and send",
  sendsMessage = true,
  onCancel,
  onReady,
}: {
  open: boolean;
  machine: CloneDialogMachine;
  repoKey: string;
  url: string;
  repoName: string;
  /** Folders of other projects on that machine: their parents are suggested. */
  otherProjectPaths: readonly string[];
  confirmLabel?: string;
  /** A message waits on the clone (the composer), or the project just opens after it (the project page). */
  sendsMessage?: boolean;
  onCancel: () => void;
  /** The copy is there: send the message to it. */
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
  const planExpired = plan.expiresAt != null && Date.now() >= plan.expiresAt;
  const start = () => {
    if (!plan.planId || busy) return;
    if (planExpired) {
      plan.refresh();
      return;
    }
    startCopyJob({
      repoKey,
      url,
      name: repoName,
      parentDir: null,
      planId: plan.planId,
      chosenMatch: plan.chosenMatch ?? null,
      displayName: repoName,
      machine,
    }, (result) => {
      if (!active.current) return;
      active.current = false;
      onReady(result);
    });
  };
  return <Dialog open={open} title={`Add a copy on ${machine.name}`} size="md"
    description={sendsMessage ? "Your message will be sent when the project is ready." : "This includes pushed changes. Other folders stay where they are."}
    onOpenChange={(next) => { if (!next) onCancel(); }}
    actions={[
      { label: busy ? "Copying project..." : planExpired ? "Refresh folder" : job?.failure ? "Retry" : confirmLabel, busy, onClick: start,
        disabled: !plan.planId || plan.placement === "blocked" || (plan.placement === "choose" && !plan.chosenMatch) },
      { label: "Cancel", onClick: onCancel },
    ]}>
    <PlannedDestination plan={plan} machineName={machine.name} targetId={machine.targetId} disabled={busy} />
    {job?.failure && <p className="mt-2 text-xs" role="alert">{job.failure.reason}</p>}
  </Dialog>;
}

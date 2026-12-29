import { Trash } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useAppStoreApi } from "../../../state/appStore";
import { useLatestCallback } from "../../../lib/stableIdentity";
import { Dialog, openDialog } from "../../ui/dialog";
import { LaneDeleteFooterStatus, LaneDeleteForm, laneDeleteLabel } from "./LaneDeleteForm";
import { useLaneDelete, type LaneDeleteChoices, type LaneDeletePick, type LaneDeleteTarget } from "./laneDeletePlan";
import {
  laneDeleteStoreInFront,
  runLaneDeletes,
  type LaneDeleteOutcome,
  type LaneDeleteSubject,
  type RunLaneDeletesOptions,
} from "./laneDeleteRun";

type LaneDeleteRequest = {
  targets: readonly LaneDeleteTarget[];
  initial?: Partial<LaneDeleteChoices>;
  /** What else the delete takes with the lanes, in one short sentence. */
  note?: ReactNode;
  /** The borrowed computers that go too, when the caller read them itself. */
  borrowedWarning?: string | null;
};

/** Deletes lanes from the page it is called on: their rows there say so. */
export function useLaneDeleteRun(): (
  picks: readonly LaneDeletePick[],
  subject?: LaneDeleteSubject,
  options?: RunLaneDeletesOptions,
) => ReturnType<typeof runLaneDeletes> {
  const store = useAppStoreApi();
  return useLatestCallback((
    picks: readonly LaneDeletePick[],
    subject?: LaneDeleteSubject,
    options?: RunLaneDeletesOptions,
  ) => runLaneDeletes(store, picks, subject, options));
}

function LaneDeleteDialog({ targets, initial, note, borrowedWarning, onClose, onConfirm }: LaneDeleteRequest & {
  onClose: () => void;
  onConfirm: (picks: LaneDeletePick[]) => void;
}) {
  const plan = useLaneDelete({ targets, active: true, initial });
  const only = targets.length === 1 ? targets[0]! : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={only ? `Delete ${only.laneName}?` : `Delete ${targets.length} lanes?`}
      icon={<Trash size={16} weight="duotone" />}
      tone="error"
      width={targets.length > 1 ? 640 : 580}
      testId="lane-delete-dialog"
      footerStart={<LaneDeleteFooterStatus plan={plan} />}
      actions={[
        { label: laneDeleteLabel(plan), variant: "solid", disabled: plan.blocked != null, onClick: () => onConfirm(plan.picks()) },
        { label: "Cancel", variant: "secondary", onClick: onClose },
      ]}
    >
      <LaneDeleteForm plan={plan} onLeave={onClose} note={note} borrowedWarning={borrowedWarning} />
    </Dialog>
  );
}

/** Closes the window that is up: one at a time. */
let closeOpenWindow: (() => void) | null = null;

/**
 * Asks about these lanes in the one delete window, then closes it and deletes
 * what the person confirmed in the background: each lane's row shows that it
 * is deleting and a toast follows it to the result. Resolves with what each
 * lane did; null when the person closed the window.
 */
export function openLaneDelete(request: LaneDeleteRequest): Promise<LaneDeleteOutcome[] | null> {
  closeOpenWindow?.();
  return new Promise((resolve) => {
    let answered = false;
    const answer = (value: LaneDeleteOutcome[] | null) => {
      if (answered) return;
      answered = true;
      resolve(value);
    };
    const close = openDialog(() => (
      <LaneDeleteDialog
        {...request}
        onClose={() => {
          answer(null);
          close();
        }}
        onConfirm={(picks) => {
          answered = true;
          close();
          void runLaneDeletes(laneDeleteStoreInFront(), picks, undefined, { preflight: true }).then(({ outcomes }) => resolve(outcomes));
        }}
      />
    ));
    closeOpenWindow = () => {
      answer(null);
      close();
    };
  });
}

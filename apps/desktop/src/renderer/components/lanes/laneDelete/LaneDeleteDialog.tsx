import { useMemo, useRef, useState, type ReactNode } from "react";
import { Trash } from "@phosphor-icons/react";
import { useAppStoreApi } from "../../../state/appStore";
import { useLatestCallback } from "../../../lib/stableIdentity";
import { Dialog, openDialog } from "../../ui/dialog";
import {
  jumpToLaneDeleteBlocker,
  LaneDeleteFooterStatus,
  LaneDeleteForm,
  laneDeleteLabel,
} from "./LaneDeleteForm";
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

function liveLaneCountsSummary(
  pickedCount: number,
  totalCount: number,
  completedCount: number,
): string | null {
  if (totalCount <= 1 && completedCount === 0) return null;
  const stayed = Math.max(0, totalCount - completedCount - pickedCount);
  const parts: string[] = [];
  if (pickedCount > 0) parts.push(`Deletes ${pickedCount} ${pickedCount === 1 ? "lane" : "lanes"}`);
  if (stayed > 0) parts.push(`${stayed} ${stayed === 1 ? "stays" : "stay"}`);
  if (completedCount > 0) parts.push(`${completedCount} deleted`);
  return parts.join(" · ") || null;
}

function LaneDeleteDialog({ targets, initial, note, borrowedWarning, onClose, onFinish }: LaneDeleteRequest & {
  onClose: () => void;
  onFinish: (outcomes: LaneDeleteOutcome[]) => void;
}) {
  const [completedKeys, setCompletedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const [running, setRunning] = useState(false);
  const [retry, setRetry] = useState(false);
  const busyRef = useRef(false);
  const recordedOutcomesRef = useRef<Map<string, LaneDeleteOutcome>>(new Map());

  const effectiveTargets = useMemo<readonly LaneDeleteTarget[]>(() => targets.map((target) => (
    completedKeys.has(target.key)
      ? {
        ...target,
        place: { kind: "chats", remove: async () => undefined },
        fixed: { ticked: false, why: "Deleted" },
      }
      : target
  )), [targets, completedKeys]);

  const plan = useLaneDelete({ targets: effectiveTargets, active: true, initial });
  const only = targets.length === 1 ? targets[0]! : null;
  const activePicked = plan.picked.filter((row) => !completedKeys.has(row.target.key));
  const summaryText = liveLaneCountsSummary(activePicked.length, targets.length, completedKeys.size);
  const firstErrorKey = Object.keys(rowErrors).find((key) => !completedKeys.has(key));
  const extraBlocker = !plan.blockers.length && firstErrorKey
    ? { key: firstErrorKey, text: rowErrors[firstErrorKey]!, tone: "blocker" as const }
    : null;

  const confirm = async () => {
    if (busyRef.current || plan.blocked != null) return;
    const picks = plan.picks().filter((pick) => !completedKeys.has(pick.target.key));
    if (!picks.length) return;
    busyRef.current = true;
    setRunning(true);
    setRowErrors({});
    try {
      const result = await runLaneDeletes(laneDeleteStoreInFront(), picks, undefined, {
        preflight: true,
        inlineFailures: true,
      });
      if (result.freshWork && Object.keys(result.freshWork).length) {
        plan.applyFreshWork(result.freshWork);
      }
      const nextCompleted = new Set(completedKeys);
      const nextErrors: Record<string, string> = {};
      for (const outcome of result.outcomes) {
        recordedOutcomesRef.current.set(outcome.pick.target.key, outcome);
        const key = outcome.pick.target.key;
        if (outcome.deleted) {
          nextCompleted.add(key);
        } else {
          nextErrors[key] = outcome.stays.join(" ") || "This lane couldn't be deleted.";
          // Freeze confirmed choices on failed lanes so retry never silently changes scope.
          plan.setChoice("localBranch", outcome.pick.choices.localBranch, key);
          plan.setChoice("githubBranch", outcome.pick.choices.githubBranch, key);
          plan.setChoice("keepChats", outcome.pick.choices.keepChats, key);
          if (!result.freshWork?.[key]) plan.checkAgain(key);
        }
      }
      if (result.done) {
        onFinish([...recordedOutcomesRef.current.values()]);
        return;
      }
      setCompletedKeys(nextCompleted);
      setRowErrors(nextErrors);
      setRetry(true);
      const jumpKey = Object.keys(nextErrors)[0];
      if (jumpKey) {
        window.requestAnimationFrame(() => jumpToLaneDeleteBlocker(jumpKey));
      }
    } finally {
      setRunning(false);
      busyRef.current = false;
    }
  };

  const progressSummary = completedKeys.size > 0
    ? { deleted: completedKeys.size, remaining: Math.max(0, targets.length - completedKeys.size), noun: completedKeys.size === 1 ? "lane" : "lanes" }
    : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busyRef.current) {
          if (recordedOutcomesRef.current.size > 0) onFinish([...recordedOutcomesRef.current.values()]);
          else onClose();
        }
      }}
      title={only ? `Delete ${only.laneName}?` : `Delete ${targets.length} lanes?`}
      icon={<Trash size={16} weight="duotone" />}
      tone="error"
      width={targets.length > 1 ? 600 : 520}
      dismissible={!running}
      testId="lane-delete-dialog"
      footerStart={(
        <LaneDeleteFooterStatus
          plan={plan}
          summaryText={summaryText}
          extraBlocker={extraBlocker}
        />
      )}
      actions={[
        {
          label: running ? "Deleting…" : laneDeleteLabel(plan, { retry, completedKeys }),
          variant: "solid",
          disabled: running || plan.blocked != null,
          onClick: () => { void confirm(); },
        },
        {
          label: completedKeys.size > 0 ? "Close" : "Cancel",
          variant: "secondary",
          disabled: running,
          onClick: () => {
            if (recordedOutcomesRef.current.size > 0) onFinish([...recordedOutcomesRef.current.values()]);
            else onClose();
          },
        },
      ]}
    >
      <LaneDeleteForm
        plan={plan}
        disabled={running}
        onLeave={() => { if (!busyRef.current) onClose(); }}
        note={note}
        borrowedWarning={borrowedWarning}
        completedKeys={completedKeys}
        rowErrors={rowErrors}
        progressSummary={progressSummary}
      />
    </Dialog>
  );
}

/** Closes the window that is up: one at a time. */
let closeOpenWindow: (() => void) | null = null;

/**
 * Asks about these lanes in the one delete window, preflights and deletes what
 * the person confirms, and keeps the window open on partial failure so completed
 * rows collapse and remaining rows explain themselves inline. Resolves with what
 * each lane did; null when closed before deleting.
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
        onFinish={(outcomes) => {
          answer(outcomes);
          close();
        }}
      />
    ));
    closeOpenWindow = () => {
      answer(null);
      close();
    };
  });
}

import { Dialog, openDialog, type DialogAction } from "../ui/dialog";
import { counted } from "./MachineUpdateImpact";

let stoppedDialogSeq = 0;

/** What the person picked after a canary stopped the rollout; null closes it with nothing more done. */
export type CanaryStoppedChoice = "retry" | "remaining" | "restart_only" | null;

/**
 * "Stopped after <canary> failed to update": the machine updated first did
 * not come back healthy, so the rest were left alone. Try again (the whole
 * set, canary first), update the rest anyway, or leave them. The install
 * dialog adds "Restart this computer only" (`restartLabel`).
 */
export function askAfterCanaryStopped(args: {
  canaryId: string;
  canaryName: string;
  untouchedCount: number;
  reason: string | null;
  timedOut: boolean;
  /** Present from this computer's install: restart here without the others. */
  restartLabel?: string;
}): Promise<CanaryStoppedChoice> {
  return new Promise<CanaryStoppedChoice>((resolve) => {
    let answered = false;
    const done = (choice: CanaryStoppedChoice, close: () => void) => {
      if (answered) return;
      answered = true;
      resolve(choice);
      close();
    };
    // Keyed per question: two stopped rollouts (even on the same canary) each
    // keep their own (a shared key would drop the first and hang its rollout).
    const left = `${counted(args.untouchedCount, "other computer was", "other computers were")} left untouched.`;
    openDialog((close) => {
      const actions: DialogAction[] = [
        { label: "Try again", variant: "solid", autoFocus: true, onClick: () => done("retry", close) },
        { label: "Update remaining anyway", variant: "secondary", onClick: () => done("remaining", close) },
      ];
      if (args.restartLabel) {
        actions.push({ label: args.restartLabel, variant: "secondary", onClick: () => done("restart_only", close) });
      }
      return (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) done(null, close);
          }}
          title={args.timedOut
            ? `Stopped: ${args.canaryName} didn't come back in time`
            : `Stopped after ${args.canaryName} failed to update`}
          description={args.reason ? `${left} ${args.reason}` : left}
          tone="warning"
          icon
          size="md"
          actions={actions}
        />
      );
    }, { key: `canary-fleet-stopped:${args.canaryId}:${++stoppedDialogSeq}` });
  });
}

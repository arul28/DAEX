import type { CopyPlan } from "../../../shared/projectCopyPlan";
import { arePathsEqual } from "../../lib/pathUtils";

/** The folder the person agreed to: its full path on the computer, and what happens there. */
export type CopyDestination = {
  placement: Exclude<CopyPlan["placement"], "blocked">;
  path: string;
};

/** The one folder a plan names, or null while it is blocked or a folder is still to be picked. */
export function copyDestinationOf(
  plan: { placement: CopyPlan["placement"] | null; displayPath: string | null },
  chosenMatch: string | null | undefined,
): CopyDestination | null {
  if (!plan.placement || plan.placement === "blocked") return null;
  const path = plan.placement === "choose" ? chosenMatch : plan.displayPath;
  return path ? { placement: plan.placement, path } : null;
}

/**
 * Whether `next` is what the person agreed to. A new copy and a folder that is
 * already there are two answers, even at one path. `tried` is a copy this
 * window already sent there: the folder it finds now can be its own.
 */
export function sameCopyDestination(agreed: CopyDestination, next: CopyDestination, tried = false): boolean {
  if (!arePathsEqual(agreed.path, next.path)) return false;
  return (agreed.placement === "clone") === (next.placement === "clone") || (tried && agreed.placement === "clone");
}

/**
 * The computer now names another folder than the one the person agreed to.
 * Nothing is copied: the message names the new folder, and only a Retry after
 * it goes there.
 */
export class CopyDestinationChangedError extends Error {
  constructor(readonly destination: CopyDestination | null, machineName: string) {
    super(destination == null
      ? `There are several folders of this project on ${machineName}. Cancel, then send again to choose one.`
      : destination.placement === "clone"
        ? `The folder on ${machineName} changed. Retry copies the project to ${destination.path}.`
        : `The project is already on ${machineName}. Retry uses ${destination.path}.`);
    this.name = "CopyDestinationChangedError";
  }
}

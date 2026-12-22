import { useEffect } from "react";

/** Which project window Home opens: the two ways, New project alone, or the GitHub clone view. */
export type AddProjectIntent = "project-add" | "project-create" | "project-clone";

/**
 * One ask to open a project window on Home from outside Home: setup's "Open a
 * project from GitHub" presses it before Home exists, so the ask waits until
 * Home mounts and takes it once.
 */
let pending: AddProjectIntent | null = null;
const listeners = new Set<() => void>();

export function requestAddProject(intent: AddProjectIntent = "project-add"): void {
  pending = intent;
  for (const listener of [...listeners]) listener();
}

/** Home takes the ask: `open` runs once per request. */
export function useAddProjectRequest(open: (intent: AddProjectIntent) => void): void {
  useEffect(() => {
    const take = () => {
      if (!pending) return;
      const intent = pending;
      pending = null;
      open(intent);
    };
    listeners.add(take);
    take();
    return () => {
      listeners.delete(take);
    };
  }, [open]);
}

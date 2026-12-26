import { useEffect } from "react";

/** Which project window Home opens: the two ways, New project alone, or the GitHub clone view. */
export type AddProjectIntent = "project-add" | "project-create" | "project-clone";

/** `repoUrl`: the repository that "project-clone" starts with. */
export type AddProjectRequest = { intent: AddProjectIntent; repoUrl?: string };

/**
 * One ask to open a project window on Home from outside Home: setup's "Open a
 * project from GitHub" presses it before Home exists, so the ask waits until
 * Home mounts and takes it once.
 */
let pending: AddProjectRequest | null = null;
const listeners = new Set<() => void>();

/**
 * Consume the pending intent outside the React hook so React Compiler cannot
 * alias-fold a module-level `let` read past the `pending = null` reset.
 */
function takePendingAddProject(): AddProjectRequest | null {
  const request = pending;
  pending = null;
  return request;
}

export function requestAddProject(intent: AddProjectIntent = "project-add", repoUrl?: string): void {
  pending = repoUrl ? { intent, repoUrl } : { intent };
  for (const listener of [...listeners]) listener();
}

/** Home takes the ask: `open` runs once per request. */
export function useAddProjectRequest(open: (request: AddProjectRequest) => void): void {
  useEffect(() => {
    const take = () => {
      const request = takePendingAddProject();
      if (request) open(request);
    };
    listeners.add(take);
    take();
    return () => {
      listeners.delete(take);
    };
  }, [open]);
}

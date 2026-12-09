import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";

export type ActiveDashboardScope = {
  /** "this-mac", or the remote machine's target id. */
  machineId: string;
  projectKey: string;
  projectName: string;
  defaultBranch: string;
  rootPath: string | null;
  hasProject: boolean;
};

/**
 * The project the new-chat page belongs to, and the machine it runs on. The
 * page and Settings › Appearance read the same scope, so both edit one saved
 * layout.
 */
export function useActiveDashboardScope(): ActiveDashboardScope {
  const project = useAppStore((s) => s.project);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const stateKey = useAppStore(selectActiveProjectStateKey);
  const rawName = project?.displayName || "Project";
  return {
    machineId: projectBinding?.kind === "remote" ? projectBinding.targetId : "this-mac",
    projectKey: stateKey ?? project?.rootPath ?? "default",
    projectName: rawName === "Browser Preview" ? "DAEX Desktop" : rawName,
    // GitHub reads take a bare branch name: "origin/main" and "refs/heads/main" are "main".
    defaultBranch: (project?.baseRef || "main").replace(/^refs\/heads\//, "").replace(/^(?:refs\/remotes\/)?origin\//, "") || "main",
    rootPath: project?.rootPath ?? null,
    hasProject: project != null,
  };
}

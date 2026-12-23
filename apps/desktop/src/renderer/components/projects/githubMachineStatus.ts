import type { GitHubStatus, OpenProjectBinding } from "../../../shared/types";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { useAppStore } from "../../state/appStore";

/**
 * A copy on the computer a project is made on, to ask that computer for its
 * GitHub sign-in: a GitHub read goes through a project. Null when nothing is
 * open, where a read without a copy asks this computer. Undefined when no
 * copy there is known: an answer would be about another computer.
 */
export async function githubStatusPinOn(targetId: string | null): Promise<OpenProjectBinding | null | undefined> {
  const { projectBinding, openRemoteProjectTabs, openProjectTabRoots } = useAppStore.getState();
  if (!targetId) {
    if (!projectBinding || projectBinding.kind === "local") return projectBinding;
    const root = openProjectTabRoots[0];
    return root ? { kind: "local", key: root, rootPath: root, displayName: "" } : undefined;
  }
  const open = [projectBinding, ...openRemoteProjectTabs].find((binding) => binding?.kind === "remote" && binding.targetId === targetId);
  if (open) return open;
  const listed = await window.ade.remoteRuntime?.listProjects?.(targetId);
  const project = listed?.find((entry) => entry.exists !== false);
  return project ? {
    kind: "remote",
    key: remoteProjectBindingKey(targetId, project.projectId),
    targetId,
    projectId: project.projectId,
    rootPath: project.rootPath,
    displayName: project.displayName,
    runtimeName: targetId,
    hostname: "",
  } : undefined;
}

/** ADE Web's stand-in while a computer has not answered: it says nothing about GitHub. */
export function isGithubStatusLoading(status: GitHubStatus | null | undefined): boolean {
  return !status || status.authFailure?.message === "GitHub status is still loading.";
}

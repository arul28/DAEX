import { useMemo } from "react";
import { accountProjectOriginUrl, resolveAccountProjectLink, type AccountProjectView } from "../../../../shared/accountProject";
import { compareTextInsensitive } from "../../../../shared/formatting";
import {
  buildRepositoryCopies,
  repositoryTabFromAccountProject,
  type RepositoryCopy,
} from "../../../../shared/repositoryTab";
import type { StorageCopySize } from "../../../../shared/types/storage";
import { useProjectRecords } from "../../../lib/useProjectRecords";
import { refreshAccountProjectList } from "../../../state/accountProjectListClient";
import { withMachineTimeout } from "../../../state/projectMachines";
import { useAccountProjectList, useRepositoryCopySources, type RepositoryCopySources } from "../../../state/useRepositoryCopies";
import { removeTargetForCopies } from "../../projects/homeProjectRows";
import { welcomeDisplayPath } from "../../projects/projectPathText";
import { requestRemoveProject } from "../../projects/removeProjectRequest";

export type ProjectEntry = {
  project: AccountProjectView;
  name: string;
  repository: string;
  copies: RepositoryCopy[];
  /** Lowercase text the search looks in. */
  text: string;
};

/** `failed`: the list could not be read, and the page offers to try again. */
export type ProjectListState = "reading" | "failed" | "signed_out" | "ready";

export const retryProjectList = (): void => void refreshAccountProjectList({ force: true });

/** Every project on the account with its copies on every computer, by name. `entries` is null until the list is read. */
export function useProjectEntries(selected?: string | null): {
  detail: ProjectEntry | null;
  state: ProjectListState;
  entries: ProjectEntry[] | null;
  sources: RepositoryCopySources;
} {
  const list = useAccountProjectList();
  const sources = useRepositoryCopySources(true);
  const projects = list.state === "ready" ? list.projects : null;
  const scopes = useMemo(() => (projects ?? []).map((project) => project.repoKey), [projects]);
  const names = useProjectRecords(scopes, null);
  const entries = useMemo((): ProjectEntry[] | null => projects?.map((project) => {
    const copies = buildRepositoryCopies(repositoryTabFromAccountProject(project), { ...sources, accountCopies: project.copies });
    const name = names.byScope.get(project.repoKey) ?? project.name;
    const repository = project.storageKind === "daex" ? "Synced privately"
      : project.storageKind === "local" ? "Local folder"
        : `${project.owner}/${project.name}`;
    const text = [name, repository, ...copies.flatMap((copy) => [copy.rootPath, welcomeDisplayPath(copy.rootPath), copy.machineName])]
      .join("\n")
      .toLowerCase();
    return { project, name, repository, copies, text };
  }).sort((left, right) => compareTextInsensitive(left.name, right.name)) ?? null, [names, projects, sources]);
  const state = list.state !== "unknown" ? list.state : list.loadFailed ? "failed" : "reading";
  const detail = useMemo(() => {
    if (!entries || !selected) return null;
    const direct = entries.find((entry) => entry.project.id === selected);
    if (direct) return direct;
    const link = resolveAccountProjectLink(selected, null, list, [], () => false);
    return "project" in link ? entries.find((entry) => entry.project.id === link.project.id) ?? null : null;
  }, [entries, list, selected]);
  return { state, entries, sources, detail };
}

/** How long a size read may take on another machine: a cold walk takes seconds. */
const SIZE_READ_TIMEOUT_MS = 30_000;

/**
 * What a copy takes, measured by its own machine with the project closed:
 * this computer's main process, or another machine's brain. Null from a
 * machine whose DAEX is too old to measure a copy, or a copy with no address.
 */
export async function readCopySize(copy: RepositoryCopy): Promise<StorageCopySize | null> {
  const pin = copy.address;
  if (!pin) return null;
  if (pin.kind === "local") {
    const getCopySize = window.ade.project.getCopySize;
    return typeof getCopySize === "function" ? await getCopySize(pin.rootPath) : null;
  }
  const getProjectCopySize = window.ade.remoteRuntime.getProjectCopySize;
  if (typeof getProjectCopySize !== "function") return null;
  const call = getProjectCopySize(pin.targetId, pin.projectId);
  const answer = await (copy.isThisMachine ? call : withMachineTimeout(call, copy.machineName, SIZE_READ_TIMEOUT_MS));
  return answer.supported ? answer.size : null;
}

/** Opens the Remove dialog on one copy; the person picks there what goes. */
export function requestRemoveCopy(entry: ProjectEntry, copy: RepositoryCopy): void {
  requestRemoveProject({
    kind: "target",
    ...removeTargetForCopies({
      key: entry.project.id,
      displayName: entry.name,
      gitOriginUrl: entry.copies.find((candidate) => candidate.gitOriginUrl)?.gitOriginUrl ?? accountProjectOriginUrl(entry.project),
      copies: entry.copies.filter((candidate) => !candidate.isAdeCloud),
      accountProjectId: entry.project.id,
      current: copy,
    }),
  });
}

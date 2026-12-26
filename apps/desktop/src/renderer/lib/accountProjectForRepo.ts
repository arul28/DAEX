import type { AccountProjectView } from "../../shared/accountProject";
import { accountRepoScopeKey } from "../../shared/accountSettingsScope";
import { normalizeGitRemoteIdentity } from "../../shared/crossMachineHandoff";
import type { GithubRepoSlug } from "../../shared/githubRemote";
import { sameRepository } from "../../shared/repositoryAliases";
import type { AppNavigationTarget } from "../../shared/types";
import { originUrlForBinding } from "../components/lanes/laneMachines";
import { readAccountProjectList, sameRepositoryNow } from "../state/accountProjectListStore";
import { canonicalAccountProjectOrigin } from "../state/adeCloudTabs";
import { useAppStore } from "../state/appStore";

/** What the account says about a GitHub repository a link names. */
type AccountProjectForRepo =
  | { state: "found"; project: AccountProjectView }
  /** The account's list was read, and the repository is not in it. */
  | { state: "absent" }
  | { state: "signed_out" }
  /** The list could not be read in time: nothing is known. */
  | { state: "unread" };

/** How long a link waits for the account's list. A brain that is starting answers late. */
const ACCOUNT_LIST_WAIT_MS = 8_000;

/**
 * The account project at exactly this address, else the one that had it before
 * a rename (`sameRepository`: joined by GitHub's repository id, so a fork never
 * matches).
 */
function projectAt(projects: readonly AccountProjectView[], address: string): AccountProjectView | null {
  return projects.find((project) => sameRepository(project.repoKey, address, null))
    ?? projects.find((project) => sameRepository(project.repoKey, address, projects))
    ?? null;
}

/**
 * The account project of a repository that no reachable computer has a copy
 * of. The list this window shows answers first; a miss is said only after a
 * read of its own, since the shown list can be an old copy.
 */
export async function accountProjectForRepo(repo: GithubRepoSlug): Promise<AccountProjectForRepo> {
  const address = accountRepoScopeKey(`https://github.com/${repo.owner}/${repo.repo}`);
  if (!address) return { state: "absent" };
  const shown = projectAt(readAccountProjectList().projects, address);
  if (shown) return { state: "found", project: shown };
  const read = window.ade?.project?.accountList;
  if (typeof read !== "function") return { state: "unread" };
  let timer: number | undefined;
  const answer = await Promise.race([
    read().catch(() => null),
    new Promise<null>((resolve) => { timer = window.setTimeout(() => resolve(null), ACCOUNT_LIST_WAIT_MS); }),
  ]);
  window.clearTimeout(timer);
  if (answer?.state === "signed_out") return { state: "signed_out" };
  if (answer?.state !== "ready") return { state: "unread" };
  const project = projectAt(answer.projects, address);
  return project ? { state: "found", project } : { state: "absent" };
}

/**
 * A saved chat of a repository that is not the one in front opens on that
 * repository's own tab: the account-project request for it. Null when the
 * link names no repository, the project in front is it (or has an address
 * nobody read), or the account doesn't have it.
 */
export async function savedChatOnItsRepository(
  link: AppNavigationTarget & { kind: "work" | "chat" },
  saved: { sessionId: string; laneId: string | null; machineKey: string | null },
  readRepoInFront: () => Promise<GithubRepoSlug | null>,
): Promise<AppNavigationTarget | null> {
  const { repoOwner, repoName } = link.envelope ?? {};
  if (!repoOwner || !repoName) return null;
  const front = useAppStore.getState().projectBinding;
  let frontKey = front ? normalizeGitRemoteIdentity(originUrlForBinding(front)) : null;
  if (front && !frontKey) {
    const readNow = await readRepoInFront();
    frontKey = readNow && `github.com/${readNow.owner}/${readNow.repo}`;
  }
  if (front && (!frontKey || sameRepositoryNow(frontKey, `github.com/${repoOwner}/${repoName}`))) return null;
  const listed = await accountProjectForRepo({ owner: repoOwner, repo: repoName });
  if (listed.state !== "found") return null;
  const { project } = listed;
  return {
    kind: "account-project",
    accountProjectId: project.id,
    name: project.displayName || project.name,
    reason: "no-copy",
    savedCopy: true,
    sessionId: saved.sessionId,
    laneId: saved.laneId ?? link.laneId,
    event: link.event,
    offset: link.offset,
    projectKey: normalizeGitRemoteIdentity(canonicalAccountProjectOrigin(project)),
    accountMachineKey: saved.machineKey,
    ...(link.startVoiceCall ? { startVoiceCall: true } : {}),
  };
}

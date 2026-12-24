import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GithubDirectPull, GitHubPrListItem, OpenProjectBinding } from "../../shared/types";
import { syntheticGithubPrId } from "../../shared/types/prs";
import { usePrsReader, type PrsRepoRef } from "../components/prs/state/prsReader";
import { getGitHubSnapshotCoalesced } from "./prReadCache";
import { selectActiveProjectRoot, useAppStore } from "../state/appStore";
import { githubPullState } from "../state/savedPullRequests";
import { useAccountGithubPulls } from "./useAccountGithubReads";

/**
 * A pull request GitHub listed, as the machine's snapshot lists one. Null when
 * GitHub names no head repository (a deleted fork): the branch match reads
 * "unknown" as this repository's own branch, and would show a stranger's pull
 * request for a lane with the same branch name.
 */
function listItemOfPull(repo: PrsRepoRef, pull: GithubDirectPull): GitHubPrListItem | null {
  const [headRepoOwner, headRepoName] = pull.headRepoFullName?.split("/") ?? [];
  if (!headRepoOwner || !headRepoName) return null;
  const coords = { repoOwner: repo.owner, repoName: repo.name, githubPrNumber: pull.number };
  return {
    id: syntheticGithubPrId(coords),
    scope: "repo",
    ...coords,
    githubUrl: pull.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
    title: pull.title,
    state: githubPullState(pull),
    isDraft: pull.draft,
    baseBranch: pull.baseRef,
    headBranch: pull.headRef,
    headRepoOwner,
    headRepoName,
    author: pull.user?.login ?? null,
    createdAt: pull.createdAt ?? "",
    updatedAt: pull.updatedAt ?? "",
    linkedPrId: null,
    linkedLaneId: null,
    linkedLaneName: null,
    adeKind: null,
    labels: [],
    isBot: false,
    commentCount: 0,
  };
}

/**
 * This window's own view of the repo's pull requests, for a chat whose machine
 * is asleep or gone and can't be asked. It reads as the PRs tab does
 * (`usePrsReader`): through an online copy's machine, else straight from GitHub
 * with the account's sign-in. Neither wakes a computer. `chatPin` names the
 * chat's machine, which is never the one asked.
 *
 * `findByBranch`: no pull request number is known, so the lane's branch must
 * find one in a list. A known number costs one small read instead
 * (`useAccountGithubPull`) and no list at all. `machineList`: that small read
 * gave no answer, so the list of the machine is asked, never GitHub again.
 *
 * `pullRequests` is null until a read succeeds. `truncated`: more pull requests
 * exist than the list has, so one it lacks can still exist. `readable` is false
 * when nothing here can read GitHub.
 */
export function useWindowMachineGithubPrs(
  chatPin: OpenProjectBinding | null,
  { findByBranch, machineList = findByBranch }: { findByBranch: boolean; machineList?: boolean },
): {
  pullRequests: GitHubPrListItem[] | null;
  truncated: boolean;
  readFailed: boolean;
  readable: boolean;
  retry: () => void;
} {
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const bindingKey = useAppStore((state) => state.projectBinding?.key ?? null);
  const reader = usePrsReader();
  const machinePin = reader.kind === "machine" && reader.pin.key !== chatPin?.key ? reader.pin : null;
  const machinePinRef = useRef(machinePin);
  machinePinRef.current = machinePin;
  const machinePinKey = machinePin?.key ?? null;
  const [snapshot, setSnapshot] = useState<{ key: string; pullRequests: GitHubPrListItem[]; truncated: boolean } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const pin = machinePinRef.current;
    if (!pin || !machineList) return;
    let cancelled = false;
    void getGitHubSnapshotCoalesced({}, { projectRoot, bindingKey, pin })
      .then((answer) => {
        if (cancelled) return;
        setSnapshot({
          key: pin.key,
          pullRequests: answer?.repoPullRequests ?? [],
          truncated: answer?.history?.repoPullRequestsMayHaveMore === true,
        });
        setFailedKey(null);
      })
      .catch((error: unknown) => {
        console.warn("[chat-pr] reading GitHub for a sleeping computer failed", error);
        if (!cancelled) setFailedKey(pin.key);
      });
    return () => { cancelled = true; };
  }, [attempt, bindingKey, machineList, projectRoot, machinePinKey]);

  // The one online copy is the chat's own machine (it went to sleep a moment ago): GitHub itself answers.
  const directRepo = machinePin || reader.kind === "none" ? null : reader.repo;
  const direct = useAccountGithubPulls(findByBranch ? directRepo : null, { state: "all", maxPages: 1 });
  const directPullRequests = useMemo(
    () => (directRepo && direct.data
      ? direct.data.flatMap((pull) => listItemOfPull(directRepo, pull) ?? [])
      : null),
    [direct.data, directRepo],
  );

  const refreshDirect = direct.refresh;
  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
    void refreshDirect();
  }, [refreshDirect]);
  const machineAnswer = snapshot?.key === machinePinKey ? snapshot : null;
  return {
    pullRequests: machinePin ? machineAnswer?.pullRequests ?? null : directPullRequests,
    truncated: machinePin ? machineAnswer?.truncated === true : direct.truncated,
    readFailed: machinePin ? failedKey === machinePinKey : direct.error != null && !direct.data,
    readable: machinePin != null || directRepo != null,
    retry,
  };
}

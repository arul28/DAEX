import { useEffect } from "react";
import type { GithubDirectPull, PrSummary } from "../../shared/types";
import { rootAppStoreApi } from "../state/appStore";
import { samePullRequest, withGithubPull } from "../state/savedPullRequests";
import { useAccountGithubPull } from "./useAccountGithubReads";

/** Puts GitHub's answer on the saved rows of that pull request, so the Work row and the lane chip say what the chat says. */
function noteGithubPull(pr: PrSummary, pull: GithubDirectPull): void {
  const store = rootAppStoreApi.getState();
  for (const slice of Object.values(store.crossMachineLanesByMachineId)) {
    const prs = slice.prs.map((row) => (samePullRequest(row, pr) ? withGithubPull(row, pull) : row));
    if (prs.every((row, index) => row === slice.prs[index])) continue;
    store.mergeCrossMachineLanes({ machineId: slice.machineId, machineName: slice.machineName, prs });
  }
}

/**
 * GitHub's own answer about a pull request whose computer rests, asked while
 * `asks` is true (`useAccountGithubPull`). Null `pr`: nothing to ask about.
 */
export function useRestingPull(pr: PrSummary | null, asks: boolean): Pick<ReturnType<typeof useAccountGithubPull>, "pull" | "error" | "supported"> {
  const { pull, error, supported } = useAccountGithubPull(
    pr ? { owner: pr.repoOwner, name: pr.repoName } : null,
    pr?.githubPrNumber ?? null,
    asks,
  );
  useEffect(() => {
    if (pr && pull) noteGithubPull(pr, pull);
  }, [pr, pull]);
  return { pull, error, supported };
}

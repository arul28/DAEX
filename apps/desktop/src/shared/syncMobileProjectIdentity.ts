import { accountRepoScopeKey } from "./accountSettingsScope";
import { isHostedRepositoryOrigin } from "./crossMachineHandoff";
import { parseGithubRemoteUrl } from "./githubRemote";

export type SyncMobileProjectRepositoryIdentity = {
  repoOwner: string | null;
  repoName: string | null;
  repoScopeKey?: string;
};

/**
 * Return the canonical repository coordinates advertised to mobile clients.
 *
 * The two fields intentionally move together: callers can only verify a
 * repository-scoped link when both coordinates came from a recognized GitHub
 * origin. A missing or non-GitHub origin must not fall back to a folder or
 * display name because two owners can use the same repository name.
 */
export function mobileProjectRepositoryIdentityFromGitOrigin(
  gitOriginUrl: string | null | undefined,
): SyncMobileProjectRepositoryIdentity {
  const repo = parseGithubRemoteUrl(gitOriginUrl);
  // Release settings also support GitLab and other hosted origins. Keep
  // these separate from the GitHub-only deep-link coordinates above.
  const scope = repo ? null : accountRepoScopeKey(gitOriginUrl);
  return {
    ...(scope && isHostedRepositoryOrigin(scope.slice("repo:".length)) ? { repoScopeKey: scope } : {}),
    repoOwner: repo?.owner ?? null,
    repoName: repo?.repo ?? null,
  };
}

import { runGit } from "../git/git";
import { canonicalGitOriginUrl, resolveCanonicalGitOrigin } from "../github/githubSshAlias";
import type { Logger } from "../logging/logger";
import { readGitOriginUrlWithoutGit } from "./recentProjectSummary";

/**
 * Which repository a project is, for code in this app's main process.
 *
 * A project is the repository, not one machine's folder: a window tab can be
 * bound to a copy on another machine, and its binding can lack the origin
 * (a tab restored from older saved state, or one the renderer built from an
 * origin it did not remember yet). So the answer comes, in order, from:
 *
 * 1. the origin the caller already holds (stamped on the binding);
 * 2. this computer's copy: the git config file, then `git config` itself
 *    when the file alone cannot settle it (an `[include]`, per-worktree
 *    config, a quoted value). Git writes `extensions.worktreeConfig` for lane
 *    worktrees, so a strict file read alone refuses ADE's own repository;
 * 3. the machine that holds the copy, from the project list its brain sends.
 *
 * A null `url` with `unknown` is no answer (its machine is offline, Git
 * failed); without it, the project has none. The result is the canonical form (an SSH alias of
 * GitHub becomes its `github.com` form).
 */
export type ProjectRepoOriginSource = {
  gitOriginUrl?: string | null;
  /** This computer's copy of the project. */
  localRootPath?: string | null;
  /** The copy on another machine, for a tab bound there. */
  remote?: { targetId: string; projectId: string } | null;
};

export type ProjectRepoOriginDeps = {
  /** The brain's project list of a paired machine; throws when it cannot answer. */
  remoteProjects?: (targetId: string) => Promise<ReadonlyArray<{ projectId: string; gitOriginUrl?: string | null }>>;
  logger?: Pick<Logger, "warn">;
};

const GIT_CONFIG_TIMEOUT_MS = 5_000;
const REMOTE_PROJECTS_TIMEOUT_MS = 8_000;

function cleanOrigin(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? canonicalGitOriginUrl(trimmed) : null;
}

/**
 * This computer's copy: the config file when it alone settles the value (no
 * process), else git. An `[include]` or per-worktree config can override the
 * origin of the main file, so only git answers then: a wrong origin would
 * clone another repository.
 */
export async function readLocalProjectOrigin(rootPath: string, logger?: Pick<Logger, "warn">): Promise<string | null> {
  return (await inspectLocalProjectOrigin(rootPath, logger)).url;
}

/** {@link readLocalProjectOrigin}, and `unknown` when Git, or ssh for an alias, gave no answer. */
export async function inspectLocalProjectOrigin(
  rootPath: string,
  logger?: Pick<Logger, "warn">,
): Promise<{ url: string | null; unknown: boolean }> {
  const answer = (value: string) => {
    const { url, lookupFailed } = resolveCanonicalGitOrigin(value);
    return { url, unknown: lookupFailed };
  };
  const fromFile = readGitOriginUrlWithoutGit(rootPath)?.trim();
  if (fromFile) return answer(fromFile);
  try {
    // With a default, a missing key is an empty answer with exit 0. Every other exit is no answer.
    const result = await runGit(["config", "--default", "", "--get", "remote.origin.url"], { cwd: rootPath, timeoutMs: GIT_CONFIG_TIMEOUT_MS });
    return result.exitCode === 0 ? answer(result.stdout) : { url: null, unknown: true };
  } catch (error) {
    logger?.warn("project_repo_origin.local_git_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { url: null, unknown: true };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** `unknown`: nobody could answer now, so a null `url` does not mean the project has no origin. */
export type ProjectRepoOrigin = { url: string | null; unknown: boolean };

export async function resolveProjectRepoOrigin(
  source: ProjectRepoOriginSource | null | undefined,
  deps: ProjectRepoOriginDeps = {},
): Promise<ProjectRepoOrigin> {
  if (!source) return { url: null, unknown: false };
  const stamped = cleanOrigin(source.gitOriginUrl);
  if (stamped) return { url: stamped, unknown: false };

  const localRootPath = typeof source.localRootPath === "string" ? source.localRootPath.trim() : "";
  if (localRootPath) return await inspectLocalProjectOrigin(localRootPath, deps.logger);

  const remote = source.remote;
  if (remote?.targetId && remote.projectId && deps.remoteProjects) {
    try {
      const projects = await withTimeout(deps.remoteProjects(remote.targetId), REMOTE_PROJECTS_TIMEOUT_MS);
      const url = cleanOrigin(projects.find((project) => project.projectId === remote.projectId)?.gitOriginUrl ?? null);
      return { url, unknown: false };
    } catch (error) {
      // Offline or too old to answer: the project still is the repository,
      // this process just cannot learn which one right now.
      deps.logger?.warn("project_repo_origin.remote_unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { url: null, unknown: true };
    }
  }
  return { url: null, unknown: false };
}

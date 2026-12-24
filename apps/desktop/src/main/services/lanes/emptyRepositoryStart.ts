import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { EMPTY_PROJECT_WORDS } from "../../../shared/emptyProjectWords";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { startBranchAtFirstCommit, writeFirstCommit } from "../git/firstCommit";
import { runGit } from "../git/git";
import { GIT_REMOTE_FETCH_TIMEOUT_MS } from "../git/gitTimeouts";
import { runGitWithGithubAuthFallback, runGitWithGithubAuthFallbackOrThrow } from "../git/gitTransportAuth";
import { GIT_ORIGIN_READ_ENV, gitSaysNoOrigin } from "../github/gitConfigOrigin";
import type { Logger } from "../logging/logger";

const LOCAL_TIMEOUT_MS = 10_000;
const REMOTE_LOOK_TIMEOUT_MS = 20_000;
const FIRST_PUSH_TIMEOUT_MS = 60_000;

export type EmptyRepositoryStart =
  /** There is work now, fetched from the remote or committed here meanwhile: resolve the start again. */
  | { kind: "has_work" }
  /** The repository has its first commit now, and the lane starts there. */
  | { kind: "started"; branch: string; startRef: string; sha: string; notes: string[] }
  /** Not an empty repository, or it can't start this way. */
  | { kind: "no" };

type Remote = "none" | "empty" | "has_work" | "not_reached";

async function lookAtRemote(cwd: string): Promise<Remote> {
  const origin = await runGit(["remote", "get-url", "origin"], { cwd, timeoutMs: LOCAL_TIMEOUT_MS, env: GIT_ORIGIN_READ_ENV });
  if (origin.exitCode !== 0 || !origin.stdout.trim()) return gitSaysNoOrigin(origin, cwd) ? "none" : "not_reached";
  // Branches and tags only: DAEX's own saves of a lane (`refs/daex/save`) are nothing to start from.
  const refs = await runGitWithGithubAuthFallback(["ls-remote", "--heads", "--tags", "origin"], { cwd, timeoutMs: REMOTE_LOOK_TIMEOUT_MS });
  if (refs.exitCode !== 0) return "not_reached";
  return refs.stdout.trim() ? "has_work" : "empty";
}

/**
 * A DAEX Cloud computer's push of the first commit, so the project has a
 * branch online from its first lane on. Only to the branch name the remote
 * gave with the clone. A refusal is logged and is no reason to stop: the lane
 * starts anyway.
 */
async function pushFirstCommit(cwd: string, branch: string, logger?: Logger): Promise<boolean> {
  const upstream = await runGit(["config", "--get", `branch.${branch}.merge`], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  if (upstream.stdout.trim() !== `refs/heads/${branch}`) {
    logger?.info("lane.empty_start.push_skipped", { reason: "remote_named_no_default_branch" });
    return false;
  }
  const pushed = await runGitWithGithubAuthFallback(
    ["push", "--no-verify", "origin", `${FIRST_COMMIT.oid}:refs/heads/${branch}`],
    { cwd, timeoutMs: FIRST_PUSH_TIMEOUT_MS },
  );
  if (pushed.exitCode !== 0) {
    logger?.warn("lane.empty_start.push_refused", { branch, error: (pushed.stderr || pushed.stdout).trim().slice(0, 400) });
    return false;
  }
  // A one-branch clone of an empty repository has no fetch rule, so Git noted nothing about origin.
  const fetchRule = await runGit(["config", "--get-all", "remote.origin.fetch"], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  if (fetchRule.exitCode !== 0) {
    await runGit(["config", "remote.origin.fetch", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  }
  // Only when Git noted nothing itself: a fetch meanwhile can have brought a newer commit.
  const ref = `refs/remotes/origin/${branch}`;
  await runGit(["update-ref", ref, FIRST_COMMIT.oid, ""], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  return (await runGit(["rev-parse", "--verify", "--quiet", ref], { cwd, timeoutMs: LOCAL_TIMEOUT_MS })).stdout.trim() === FIRST_COMMIT.oid;
}

/**
 * The start of a lane in a repository with no commit at all: DAEX makes the
 * first one (`FIRST_COMMIT`, no files), so a person is never asked to. The
 * remote is looked at before: work there is fetched and used instead.
 */
export async function startEmptyRepository(
  projectRoot: string,
  logger?: Logger,
): Promise<EmptyRepositoryStart> {
  const git = (args: string[]) => runGit(args, { cwd: projectRoot, timeoutMs: LOCAL_TIMEOUT_MS });
  const refs = await git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  if (refs.exitCode !== 0 || refs.stdout.trim()) return { kind: "no" };
  const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = head.exitCode === 0 ? head.stdout.trim() : "";
  if (!branch) return { kind: "no" };

  /** False for a remote with tags and no branch: nothing there to start from. */
  const fetchedRemoteWork = async (): Promise<boolean> => {
    await runGitWithGithubAuthFallbackOrThrow(["fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"], {
      cwd: projectRoot,
      timeoutMs: GIT_REMOTE_FETCH_TIMEOUT_MS,
    });
    return Boolean((await git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/origin"])).stdout.trim());
  };
  const remote = await lookAtRemote(projectRoot);
  if (remote === "has_work" && await fetchedRemoteWork()) return { kind: "has_work" };

  if (!await writeFirstCommit(projectRoot)) return { kind: "no" };

  let pushed = false;
  if (remote === "empty" && isAdeCloudComputer()) {
    pushed = await pushFirstCommit(projectRoot, branch, logger);
    // Refused because somebody was faster: their work is the start.
    if (!pushed && await lookAtRemote(projectRoot) === "has_work" && await fetchedRemoteWork()) return { kind: "has_work" };
  }

  const start = await startBranchAtFirstCommit(projectRoot, branch);
  if (!start) return { kind: "no" };
  if (start !== FIRST_COMMIT.oid) return { kind: "has_work" };
  logger?.info("lane.empty_start.started", { branch, remote, pushed });
  return {
    kind: "started",
    branch,
    startRef: pushed ? `origin/${branch}` : branch,
    sha: FIRST_COMMIT.oid,
    notes: remote === "not_reached" ? [EMPTY_PROJECT_WORDS.startedEmptyOffline] : [],
  };
}

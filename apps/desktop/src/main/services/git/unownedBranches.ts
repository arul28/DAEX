import { createHash } from "node:crypto";
import path from "node:path";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { BRAND } from "../../../shared/brand";
import { localBranchNamesOfLaneRef } from "../../../shared/laneBaseResolution";
import { changesAlreadyIn } from "./branchSafety";
import { runGit } from "./git";
import { GIT_ENGLISH_MESSAGES_ENV, GIT_NO_LAZY_FETCH_ENV } from "./gitReadEnv";
import { runGitWithGithubAuthFallback } from "./gitTransportAuth";

/**
 * Work on a local branch that no lane names (`git switch -c x`, a commit, and
 * back; or a branch kept when its lane was deleted): with a cloud computer it
 * is lost, and no lane's read shows it.
 */
export type UnownedBranch = {
  /** Without `refs/heads/`. */
  name: string;
  tip: string;
  /** Commits on it that no branch on GitHub has. */
  ahead: number;
  /** Whether no branch on GitHub has this commit of the branch. */
  offGithub: (commit: string) => boolean;
};

const READ_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Each squash-merge check is a few git calls, so only the newest branches get one. The rest count as not saved. */
const SQUASH_CHECKS = 20;
const SQUASH_CHECK_TIMEOUT_MS = 10_000;
const READ_ENV: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", ...GIT_ENGLISH_MESSAGES_ENV, ...GIT_NO_LAZY_FETCH_ENV };
const DEFAULT_BRANCH_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];

export const UNOWNED_BRANCH_ID_PREFIX = "branch:";
/** A name that isn't UTF-8 arrives with this sign in it. Two such names can look the same, and neither can be asked for by name: only the commit says which. */
export const isUnreadableName = (name: string | null | undefined): boolean => name?.includes("\uFFFD") === true;
/** Names such a branch where a lane's id goes (a saved copy, the work check): the same between rounds and in both. */
export const unownedBranchId = (projectRoot: string, name: string, tip = ""): string =>
  `${UNOWNED_BRANCH_ID_PREFIX}${createHash("sha256").update(`${path.resolve(projectRoot)}\0${isUnreadableName(name) ? `${name}\0${tip}` : name}`, "utf8").digest("hex").slice(0, 32)}`;

/** The same for a lane's staged version that its files no longer hold. */
export const STAGED_VERSION_ID_PREFIX = "staged:";
export const stagedVersionId = (laneId: string): string =>
  `${STAGED_VERSION_ID_PREFIX}${createHash("sha256").update(laneId, "utf8").digest("hex").slice(0, 32)}`;

/** Git's whole answer. An error or an answer that was cut off is "can't tell", never "nothing". */
async function wholeAnswer(cwd: string, args: string[], stdin?: string): Promise<{ lines: string[]; stderr: string }> {
  const result = await runGit(args, { cwd, timeoutMs: READ_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT_BYTES, env: READ_ENV, ...(stdin != null ? { stdin } : {}) });
  if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) {
    throw new Error(`${BRAND.NAME} couldn't read this project's branches (${result.stderr.trim().split(/\r?\n/, 1)[0] || `git ${args[0]}`}).`);
  }
  return { lines: result.stdout.split(/\r?\n/).filter(Boolean), stderr: result.stderr };
}

/** The commits GitHub keeps for its pull requests, after their branches are gone too. None when it doesn't say: their branches then count as not saved. */
async function pullRequestHeads(cwd: string): Promise<string[]> {
  const listed = await runGitWithGithubAuthFallback(["ls-remote", "origin", "refs/pull/*/head"], { cwd, timeoutMs: 30_000, maxOutputBytes: MAX_OUTPUT_BYTES, env: READ_ENV });
  if (listed.exitCode !== 0 || listed.timedOut || listed.stdoutTruncated) return [];
  return listed.stdout.split(/\r?\n/).map((line) => line.split(/\s/, 1)[0] ?? "").filter(Boolean);
}

/**
 * The project's local branches that no lane names and that hold commits
 * nothing else keeps: no branch and no pull request on GitHub, and no lane's
 * own branch. Newest first. Only `refs/heads`, so DAEX's own refs never count.
 * Throws when git can't say.
 *
 * The number of git calls is fixed, whatever the number of branches: the
 * branches, and the commits GitHub lacks with their parents; what each branch
 * holds is worked out from those. Only when a branch is left after that comes
 * the question about pull requests, and the squash-merge check of the newest.
 */
export async function readUnownedBranches(args: {
  cwd: string;
  /** The stored ref of every lane of the project, archived lanes too. */
  laneRefs: ReadonlyArray<string | null | undefined>;
  /** The commits GitHub's branches are at, as asked just now (all here). Without it, the remote-tracking refs say. */
  onGithub?: readonly string[];
  /** False once the caller's time is up: the branches not checked for a squash merge by then count as not saved. */
  mayGoOn?: () => boolean;
}): Promise<UnownedBranch[]> {
  const { cwd } = args;
  const listed = await wholeAnswer(cwd, ["for-each-ref", "--sort=-committerdate", "--format=%(objectname) %(refname)", "refs/heads", ...(args.onGithub ? DEFAULT_BRANCH_REFS : ["refs/remotes"])]);
  // A branch git can't read is left out with only a warning, and it may hold work.
  if (listed.stderr.split(/\r?\n/).some((line) => line.trim() && !/dangling symref|refs\/remotes\//.test(line))) {
    throw new Error(`${BRAND.NAME} couldn't read every branch of this project.`);
  }
  const refs = listed.lines.map((line) => ({ sha: line.slice(0, line.indexOf(" ")), ref: line.slice(line.indexOf(" ") + 1) }));
  const heads = refs.filter(({ ref }) => ref.startsWith("refs/heads/")).map(({ sha, ref }) => ({ sha, name: ref.slice("refs/heads/".length) }));
  const names = new Set(heads.map(({ name }) => name));
  // A stored `origin/x` can be the local branch of that very name. The lane's own save reads the first that is there, and only that one.
  const owned = new Set(args.laneRefs.map((ref) => localBranchNamesOfLaneRef(ref).find((name) => names.has(name))));
  const isOwned = (name: string): boolean => owned.has(name) && !isUnreadableName(name);
  const free = heads.filter(({ name }) => !isOwned(name));
  if (free.length === 0) return [];

  const defaultBranch = DEFAULT_BRANCH_REFS.map((ref) => refs.find((entry) => entry.ref === ref)?.sha).find(Boolean) ?? null;
  const onGithub = args.onGithub ?? refs.filter(({ ref }) => ref.startsWith("refs/remotes/")).map(({ sha }) => sha);
  const asked = [...heads.map(({ sha }) => sha), ...(defaultBranch ? [defaultBranch] : []), ...onGithub.map((sha) => `^${sha}`)];
  /** Every commit GitHub's branches lack, with its parents. */
  const missing = new Map<string, string[]>();
  for (const line of (await wholeAnswer(cwd, ["rev-list", "--parents", "--stdin"], `${asked.join("\n")}\n`)).lines) {
    const [sha, ...parents] = line.split(" ");
    missing.set(sha!, parents);
  }
  const missingFrom = (tips: Iterable<string>): Set<string> => {
    const seen = new Set<string>();
    const next = [...tips];
    while (next.length) {
      const sha = next.pop()!;
      const parents = seen.has(sha) ? undefined : missing.get(sha);
      if (!parents) continue;
      seen.add(sha);
      next.push(...parents);
    }
    return seen;
  };
  const left = (branches: typeof free, kept: Set<string>) =>
    branches.filter(({ sha }) => [...missingFrom([sha])].some((commit) => !kept.has(commit) && commit !== FIRST_COMMIT.oid));
  const lanesHold = heads.filter(({ name }) => isOwned(name)).map(({ sha }) => sha);
  let branches = left(free, missingFrom(lanesHold));
  if (branches.length === 0) return [];
  branches = left(branches, missingFrom([...lanesHold, ...await pullRequestHeads(cwd)]));

  // Squash-merged: its changes are in the default branch, as far as GitHub has that one.
  const base = defaultBranch && !missing.has(defaultBranch) ? defaultBranch : null;
  const merged = new Set<(typeof branches)[number]>();
  // Following renames takes seconds on an old branch that conflicts, so a merge without them rules those out first.
  const conflicts = async (sha: string) =>
    (await runGit(["-c", "merge.renames=false", "merge-tree", "--write-tree", base!, sha], { cwd, timeoutMs: SQUASH_CHECK_TIMEOUT_MS, env: READ_ENV })).exitCode !== 0;
  // A branch that ends where it started (a commit and its revert) would read as merged, and nothing has its commits.
  const changesFiles = async (sha: string) =>
    (await runGit(["diff", "--quiet", "--no-ext-diff", "--no-renames", "--ignore-submodules=none", `${base!}...${sha}`], { cwd, timeoutMs: SQUASH_CHECK_TIMEOUT_MS, env: READ_ENV })).exitCode === 1;
  for (const branch of base ? branches.slice(0, SQUASH_CHECKS) : []) {
    const { sha } = branch;
    if (args.mayGoOn?.() === false) break;
    if (!(await conflicts(sha)) && await changesFiles(sha) && await changesAlreadyIn(cwd, base!, sha, SQUASH_CHECK_TIMEOUT_MS)) merged.add(branch);
  }
  return branches.filter((branch) => !merged.has(branch)).map(({ name, sha }) => ({ name, tip: sha, ahead: missingFrom([sha]).size, offGithub: (commit) => missing.has(commit) }));
}

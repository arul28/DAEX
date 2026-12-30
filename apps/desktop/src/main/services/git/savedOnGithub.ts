/**
 * Whether GitHub has a commit: the one rule for a lane's delete on this
 * computer (`getDeleteRisk`), for the check before a cloud computer goes
 * (`readUnsavedWork`, `cloudPushWork.ts`), and for branches no lane names
 * (`unownedBranches.ts`).
 *
 * A commit is saved when any branch or any pull request on GitHub holds it.
 * GitHub keeps a pull request's last commit as `refs/pull/<n>/head` for good,
 * also after its branch is deleted: that is how a squash merge counts. That the
 * base branch has the same files says nothing about the commits: a commit and
 * its revert change no file, and GitHub has neither.
 *
 * GitHub itself is asked each time; lanes read at the same moment share one
 * request per repository. What this clone remembers of GitHub (its
 * remote-tracking refs, DAEX's record of a pull request) only says where to
 * look: a delete that trusts it loses the work of a branch that was deleted or
 * force-pushed on GitHub since.
 */
import path from "node:path";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { runGit } from "./git";
import { GIT_ENGLISH_MESSAGES_ENV, GIT_NO_LAZY_FETCH_ENV } from "./gitReadEnv";
import { runGitWithGithubAuthFallback } from "./gitTransportAuth";

/** What GitHub holds, by its own list. `ok: false`: it didn't answer, so nothing is known. */
export type GithubTips = {
  ok: true;
  /** The last commit of every branch and pull request. */
  tips: ReadonlySet<string>;
  /** The default branch's last commit. */
  head: string | null;
  heads: ReadonlyMap<string, string>;
  pulls: ReadonlyMap<number, string>;
} | { ok: false };

/** `unchecked`: GitHub didn't answer, or git couldn't compare. Never said as "lost", and never as "saved" (`count` can be 0). */
export type CommitsNotOnGithub = { count: number; unchecked: boolean };

/** A pull request DAEX recorded for the lane. */
export type LanePullRequestHead = { number: number };

const LIST_TIMEOUT_MS = 30_000;
const LIST_MAX_BYTES = 64 * 1024 * 1024;
/** A failed ask is not repeated for each lane of a batch. */
const FAILED_ASK_KEPT_MS = 15_000;
/** Branches this clone saw the commits on that are looked at again. */
const SEEN_ON_MAX = 20;
/** Other branches that went on since this clone last fetched: with more of them, the answer is "could not check". */
const OTHER_BRANCHES_MAX = 100;
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const READ_ENV: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", ...GIT_ENGLISH_MESSAGES_ENV, ...GIT_NO_LAZY_FETCH_ENV };

const asking = new Map<string, Promise<GithubTips>>();
/** When a repository last gave no answer. */
const failed = new Map<string, number>();

async function repositoryKey(cwd: string): Promise<string> {
  const common = await runGit(["rev-parse", "--git-common-dir"], { cwd, timeoutMs: 8_000 });
  return common.exitCode === 0 && common.stdout.trim() ? path.resolve(cwd, common.stdout.trim()) : path.resolve(cwd);
}

async function askGithub(cwd: string): Promise<GithubTips> {
  const listed = await runGitWithGithubAuthFallback(
    ["ls-remote", "origin", "HEAD", "refs/heads/*", "refs/pull/*/head"],
    { cwd, timeoutMs: LIST_TIMEOUT_MS, maxOutputBytes: LIST_MAX_BYTES, env: READ_ENV },
  );
  if (listed.exitCode !== 0 || listed.timedOut || listed.stdoutTruncated) {
    // No remote at all: there is nobody to ask, and nothing of it is anywhere else.
    const origin = await runGit(["remote", "get-url", "origin"], { cwd, timeoutMs: 8_000 });
    return origin.exitCode !== 0 && !origin.timedOut ? { ok: true, tips: new Set(), head: null, heads: new Map(), pulls: new Map() } : { ok: false };
  }
  const tips = new Set<string>();
  const heads = new Map<string, string>();
  const pulls = new Map<number, string>();
  let head: string | null = null;
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [sha, ref] = line.split("\t");
    if (!sha || !ref || !FULL_SHA.test(sha)) continue;
    tips.add(sha);
    if (ref === "HEAD") head = sha;
    if (ref.startsWith("refs/heads/")) heads.set(ref.slice("refs/heads/".length), sha);
    const pull = /^refs\/pull\/(\d+)\/head$/.exec(ref)?.[1];
    if (pull) pulls.set(Number(pull), sha);
  }
  return { ok: true, tips, head, heads, pulls };
}

/**
 * Every branch and pull request head GitHub has now. Callers at the same time
 * share one request per repository. An answer is not kept for later ones: the
 * branch can be deleted on GitHub a moment after.
 */
export async function readGithubTips(cwd: string): Promise<GithubTips> {
  const key = await repositoryKey(cwd);
  const running = asking.get(key);
  if (running) return await running;
  const failedAt = failed.get(key) ?? 0;
  if (Date.now() - failedAt < FAILED_ASK_KEPT_MS) return { ok: false };
  const answer = askGithub(cwd).catch((): GithubTips => ({ ok: false }));
  asking.set(key, answer);
  try {
    const github = await answer;
    if (github.ok) failed.delete(key);
    else failed.set(key, Date.now());
    return github;
  } finally {
    asking.delete(key);
  }
}

/** The commits of `ref` that none of `held` reaches; null when git can't say. Commits this clone lacks are passed over. */
async function countWithout(cwd: string, ref: string, held: Iterable<string>, timeoutMs: number): Promise<number | null> {
  const result = await runGit(
    ["rev-list", "--count", "--ignore-missing", ref, "--stdin"],
    { cwd, timeoutMs, env: GIT_NO_LAZY_FETCH_ENV, stdin: [...held].map((sha) => `^${sha}\n`).join("") },
  );
  const count = result.exitCode === 0 ? Number.parseInt(result.stdout.trim(), 10) : Number.NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/** Of `heads` (ref on GitHub to commit), the refs whose commit this clone lacks; null when git can't say. */
async function notHere(cwd: string, heads: ReadonlyMap<string, string>, timeoutMs: number): Promise<string[] | null> {
  if (heads.size === 0) return [];
  const checked = await runGit(["cat-file", "--batch-check"], { cwd, timeoutMs, env: GIT_NO_LAZY_FETCH_ENV, stdin: [...heads.values()].map((sha) => `${sha}\n`).join("") });
  if (checked.exitCode !== 0) return null;
  const here = new Set(checked.stdout.split(/\r?\n/).map((line) => line.split(" ")).filter((parts) => parts[1] === "commit").map((parts) => parts[0]!));
  return [...heads].filter(([, sha]) => !here.has(sha)).map(([ref]) => ref);
}

type SavedAsk = {
  cwd: string;
  /** What to look for: a branch by its full ref, HEAD, or a commit. */
  ref: string;
  /** The branch the lane started from, where its commits can be merged; null when unknown. */
  baseBranch: string | null;
  pullRequests: readonly LanePullRequestHead[];
  timeoutMs: number;
};

async function compareWith(github: GithubTips, tip: string, args: SavedAsk): Promise<CommitsNotOnGithub> {
  const { cwd, ref, baseBranch, pullRequests, timeoutMs } = args;
  const saved: CommitsNotOnGithub = { count: 0, unchecked: false };
  if (!github.ok) {
    // What this clone last saw of GitHub is a guess: good for a number, never for "saved".
    const guess = await runGit(["rev-list", "--count", tip, "--not", "--remotes=origin"], { cwd, timeoutMs, env: GIT_NO_LAZY_FETCH_ENV });
    return { count: guess.exitCode === 0 ? Number.parseInt(guess.stdout.trim(), 10) || 0 : 0, unchecked: true };
  }
  if (github.tips.has(tip)) return saved;
  let left = await countWithout(cwd, tip, github.tips, timeoutMs);
  if (left === 0) return saved;

  // The branches and pull requests that can hold these commits may have gone on since this clone last saw them, so
  // their last commit is not here to compare with. Fetched with no ref, so nothing in the repository changes.
  const candidates = new Map<string, string>();
  const add = (name: string, sha: string | null | undefined): void => {
    if (sha) candidates.set(name, sha);
  };
  add("HEAD", github.head);
  for (const branch of [baseBranch, ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null]) {
    if (branch) add(`refs/heads/${branch}`, github.heads.get(branch));
  }
  for (const pull of pullRequests) add(`refs/pull/${pull.number}/head`, github.pulls.get(pull.number));
  const seenOn = await runGit(["for-each-ref", `--contains=${tip}`, `--count=${SEEN_ON_MAX}`, "--format=%(refname)", "refs/remotes/origin"], { cwd, timeoutMs, env: GIT_NO_LAZY_FETCH_ENV });
  for (const line of seenOn.exitCode === 0 ? seenOn.stdout.split(/\r?\n/) : []) {
    const branch = line.trim().slice("refs/remotes/origin/".length);
    if (branch) add(`refs/heads/${branch}`, github.heads.get(branch));
  }
  let complete = seenOn.exitCode === 0;
  // Then every other branch: one made from these commits elsewhere holds them too. A pull request that DAEX has no
  // record of is not looked at (a repository has thousands): its work can read as not on GitHub, never as saved.
  const others = new Map([...github.heads].map(([branch, sha]) => [`refs/heads/${branch}`, sha]));
  for (const [heads, max] of [[candidates, Infinity], [others, OTHER_BRANCHES_MAX]] as const) {
    const missing = await notHere(cwd, heads, timeoutMs);
    if (!missing || missing.length > max) complete = false;
    if (!missing?.length || missing.length > max) continue;
    const fetched = await runGitWithGithubAuthFallback(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", ...missing], { cwd, timeoutMs: LIST_TIMEOUT_MS, env: READ_ENV });
    if (fetched.exitCode !== 0) complete = false;
    left = await countWithout(cwd, tip, github.tips, timeoutMs);
    if (left === 0) return saved;
  }
  if (left == null) return { count: 0, unchecked: true };
  return { count: left, unchecked: !complete };
}

/**
 * How many commits of `ref` GitHub doesn't have now. Only what GitHub lists at
 * this moment for this repository's `origin` counts: a branch deleted or
 * force-pushed there leaves its old ref in this clone, and another remote is
 * not the lane's repository. `unchecked` when GitHub didn't answer or git
 * couldn't compare all of it: the caller says "could not check", never
 * "saved". Throws when `ref` can't be read.
 */
export async function commitsNotOnGithub(args: SavedAsk): Promise<CommitsNotOnGithub> {
  const { cwd, ref, timeoutMs } = args;
  const read = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeoutMs });
  const tip = read.exitCode === 0 ? read.stdout.trim() : "";
  if (!tip) throw new Error("The lane's last commit couldn't be read.");
  // The first commit DAEX makes in an empty project holds no work.
  if (tip === FIRST_COMMIT.oid) return { count: 0, unchecked: false };
  return await compareWith(await readGithubTips(cwd), tip, args);
}

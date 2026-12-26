/**
 * Whether GitHub has a commit: the one rule for a lane's delete on this
 * computer (`getDeleteRisk`), for the check before a cloud computer goes
 * (`readUnsavedWork`, `cloudPushWork.ts`), and for branches no lane names
 * (`unownedBranches.ts`).
 *
 * A commit is saved when any branch or any pull request on GitHub holds it.
 * GitHub keeps a pull request's last commit as `refs/pull/<n>/head` for good,
 * also after its branch is deleted. A merge that conflicts today says nothing
 * about that: the base branch may have changed the same lines since.
 *
 * Cheapest first: the remote-tracking refs, DAEX's own record of the lane's
 * pull requests, the squash-merge look at the base, and only then GitHub, one
 * request per repository that is kept for a while.
 */
import path from "node:path";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { changesAlreadyIn } from "./branchSafety";
import { runGit } from "./git";
import { GIT_ENGLISH_MESSAGES_ENV, GIT_NO_LAZY_FETCH_ENV } from "./gitReadEnv";
import { runGitWithGithubAuthFallback } from "./gitTransportAuth";

/** What GitHub holds, by its own list. `ok: false`: it didn't answer, so nothing is known. */
export type GithubTips = { ok: true; tips: ReadonlySet<string>; pulls: ReadonlyMap<number, string> } | { ok: false };

/** `unchecked`: the commits may be on GitHub, which didn't answer. Never said as "lost". */
export type CommitsNotOnGithub = { count: number; unchecked: boolean };

/** A pull request DAEX recorded for the lane. `sha`: its last commit, once it is merged or closed (an open one can move). */
export type LanePullRequestHead = { number: number; sha: string | null };

const LIST_TIMEOUT_MS = 30_000;
const LIST_MAX_BYTES = 64 * 1024 * 1024;
/** A list answers for this long. A commit it does hold never becomes unsaved, so only a "no" can be out of date. */
const TIPS_KEPT_MS = 60_000;
/** A failed ask is not repeated for each lane of a batch. */
const FAILED_ASK_KEPT_MS = 15_000;
/** Repositories kept at once. */
const TIPS_KEPT_REPOSITORIES = 20;
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const READ_ENV: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", ...GIT_ENGLISH_MESSAGES_ENV, ...GIT_NO_LAZY_FETCH_ENV };

const kept = new Map<string, { at: number; answer: Promise<GithubTips> }>();

async function repositoryKey(cwd: string): Promise<string> {
  const common = await runGit(["rev-parse", "--git-common-dir"], { cwd, timeoutMs: 8_000 });
  return common.exitCode === 0 && common.stdout.trim() ? path.resolve(cwd, common.stdout.trim()) : path.resolve(cwd);
}

async function askGithub(cwd: string): Promise<GithubTips> {
  const listed = await runGitWithGithubAuthFallback(
    ["ls-remote", "origin", "refs/heads/*", "refs/pull/*/head"],
    { cwd, timeoutMs: LIST_TIMEOUT_MS, maxOutputBytes: LIST_MAX_BYTES, env: READ_ENV },
  );
  if (listed.exitCode !== 0 || listed.timedOut || listed.stdoutTruncated) {
    // No remote at all: there is nobody to ask, and nothing of it is anywhere else.
    const origin = await runGit(["remote", "get-url", "origin"], { cwd, timeoutMs: 8_000 });
    return origin.exitCode !== 0 && !origin.timedOut ? { ok: true, tips: new Set(), pulls: new Map() } : { ok: false };
  }
  const tips = new Set<string>();
  const pulls = new Map<number, string>();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [sha, ref] = line.split("\t");
    if (!sha || !ref || !FULL_SHA.test(sha)) continue;
    tips.add(sha);
    const pull = /^refs\/pull\/(\d+)\/head$/.exec(ref)?.[1];
    if (pull) pulls.set(Number(pull), sha);
  }
  return { ok: true, tips, pulls };
}

/** Every branch and pull request head GitHub has. One request per repository, shared by callers at the same time. */
export async function readGithubTips(cwd: string, now: number = Date.now()): Promise<GithubTips> {
  const key = await repositoryKey(cwd);
  const known = kept.get(key);
  if (known) {
    const answer = await known.answer;
    if (now - known.at < (answer.ok ? TIPS_KEPT_MS : FAILED_ASK_KEPT_MS)) return answer;
  }
  // Another caller may have asked again while this one waited.
  const current = kept.get(key);
  if (current && current !== known) return await current.answer;
  const asked = { at: now, answer: askGithub(cwd).catch((): GithubTips => ({ ok: false })) };
  kept.delete(key);
  kept.set(key, asked);
  if (kept.size > TIPS_KEPT_REPOSITORIES) kept.delete(kept.keys().next().value!);
  return await asked.answer;
}

/** The commits of `ref` that neither a remote-tracking ref nor `held` reaches. Commits this clone lacks are passed over. */
async function countWithout(cwd: string, ref: string, held: Iterable<string>, timeoutMs: number): Promise<number | null> {
  const result = await runGit(
    // `--stdin` before `--not`: whether a `--not` reaches what stdin names differs between git versions.
    ["rev-list", "--count", "--ignore-missing", ref, "--stdin", "--not", "--remotes"],
    { cwd, timeoutMs, env: GIT_NO_LAZY_FETCH_ENV, stdin: [...held].map((sha) => `^${sha}\n`).join("") },
  );
  return result.exitCode === 0 ? Number.parseInt(result.stdout.trim(), 10) || 0 : null;
}

/**
 * Of `count` commits on `ref` that no remote-tracking ref has, how many GitHub
 * doesn't have either. The caller did the first count, since what a failure
 * there means is its own (a branch that is gone, a folder with no commit).
 */
export async function commitsNotOnGithub(args: {
  cwd: string;
  ref: string;
  count: number;
  /** The remote's base branch, for the squash-merge look; null when unknown. */
  base: string | null;
  pullRequests: readonly LanePullRequestHead[];
  timeoutMs: number;
}): Promise<CommitsNotOnGithub> {
  const { cwd, ref, count, base, pullRequests, timeoutMs } = args;
  const saved: CommitsNotOnGithub = { count: 0, unchecked: false };
  if (count === 0) return saved;
  const tip = (await runGit(["rev-parse", "--verify", `${ref}^{commit}`], { cwd, timeoutMs })).stdout.trim();
  // The first commit DAEX makes in an empty project holds no work.
  if (count === 1 && tip === FIRST_COMMIT.oid) return saved;

  const recorded = pullRequests.flatMap(({ sha }) => (sha && FULL_SHA.test(sha) ? [sha] : []));
  if (recorded.length > 0 && (recorded.includes(tip) || await countWithout(cwd, ref, recorded, timeoutMs) === 0)) return saved;
  if (base && await changesAlreadyIn(cwd, base, ref, timeoutMs)) return saved;

  const github = await readGithubTips(cwd);
  if (!github.ok) return { count, unchecked: true };
  if (github.tips.has(tip)) return saved;
  if (github.tips.size === 0) return { count, unchecked: false };
  const left = await countWithout(cwd, ref, github.tips, timeoutMs);
  if (left === 0) return saved;

  // The pull request went on after this clone last saw it (an "Update branch" on GitHub): its head is
  // not here yet, and it holds these commits. Fetched with no ref, so nothing in the repository changes.
  for (const number of new Set(pullRequests.map((pull) => pull.number))) {
    const sha = github.pulls.get(number);
    if (!sha) continue;
    const here = await runGit(["cat-file", "-e", `${sha}^{commit}`], { cwd, timeoutMs, env: GIT_NO_LAZY_FETCH_ENV });
    if (here.exitCode === 0) continue;
    await runGitWithGithubAuthFallback(["fetch", "--no-tags", "--no-write-fetch-head", "origin", `refs/pull/${number}/head`], { cwd, timeoutMs: LIST_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: "0" } });
    if (await countWithout(cwd, ref, [sha], timeoutMs) === 0) return saved;
  }
  return { count: left ?? count, unchecked: false };
}

import fs from "node:fs";
import path from "node:path";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { hasLocalBranch } from "./branchSafety";
import { runGit } from "./git";

const LOCAL_TIMEOUT_MS = 15_000;

/** Git's own id of a tree with no files. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Writes the one first commit (`FIRST_COMMIT`) into the repository at `cwd`,
 * with no branch on it yet. False when it can't be made there (a SHA-256
 * repository gives it another id, and then it isn't the shared one).
 */
export async function writeFirstCommit(cwd: string): Promise<boolean> {
  const tree = await runGit(["hash-object", "-t", "tree", "-w", "--stdin"], { cwd, timeoutMs: LOCAL_TIMEOUT_MS, stdin: "" });
  if (tree.exitCode !== 0) return false;
  const commit = await runGit(["hash-object", "-t", "commit", "-w", "--stdin"], { cwd, timeoutMs: LOCAL_TIMEOUT_MS, stdin: FIRST_COMMIT.text });
  return commit.exitCode === 0 && commit.stdout.trim() === FIRST_COMMIT.oid;
}

/**
 * Whether the repository at `cwd` holds no commit of anybody: HEAD names a
 * branch that is not there yet, and no other local branch has a commit that
 * the remotes lack (`git switch --orphan` leaves one behind). DAEX's own first
 * commit is nobody's work. False or an error whenever Git can't tell, so a
 * damaged branch is never taken for an empty project.
 */
export async function hasNoCommitYet(cwd: string, timeoutMs = LOCAL_TIMEOUT_MS): Promise<boolean> {
  const head = await runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd, timeoutMs });
  const ref = head.exitCode === 0 ? head.stdout.trim() : "";
  if (!ref.startsWith("refs/heads/") || await hasLocalBranch(cwd, ref.slice("refs/heads/".length))) return false;
  const commits = await runGit(["rev-list", "--max-count=2", "--branches", "--not", "--remotes"], { cwd, timeoutMs });
  return commits.exitCode === 0 && commits.stdout.split(/\r?\n/).every((sha) => !sha || sha === FIRST_COMMIT.oid);
}

/**
 * Puts `branch`, which has no commit, on the first commit. It writes no file
 * and no index entry: what the folder holds stays there as uncommitted work.
 * Returns the branch's commit: another one when somebody was faster, and null
 * when it still has none.
 */
export async function startBranchAtFirstCommit(cwd: string, branch: string): Promise<string | null> {
  if (!await writeFirstCommit(cwd)) return null;
  const ref = `refs/heads/${branch}`;
  // The empty old value: only while the branch is not there.
  const made = await runGit(["update-ref", ref, FIRST_COMMIT.oid, ""], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  if (made.exitCode === 0) {
    // A clone of an empty project has no index, and DAEX takes a folder without one for a copy that was cut off.
    const index = await runGit(["rev-parse", "--git-path", "index"], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
    if (index.exitCode === 0 && !fs.existsSync(path.resolve(cwd, index.stdout.trim()))) {
      await runGit(["read-tree", FIRST_COMMIT.oid], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
    }
    return FIRST_COMMIT.oid;
  }
  const taken = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  return taken.exitCode === 0 ? taken.stdout.trim() : null;
}

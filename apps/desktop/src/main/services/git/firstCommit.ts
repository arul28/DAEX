import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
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
 * Puts `branch`, which has no commit, on the first commit. It writes no file
 * and no index entry: what the folder holds stays there as uncommitted work.
 * True when the branch has a commit now, also one that somebody else made in
 * the same moment.
 */
export async function startBranchAtFirstCommit(cwd: string, branch: string): Promise<boolean> {
  if (!await writeFirstCommit(cwd)) return false;
  const ref = `refs/heads/${branch}`;
  // The empty old value: only while the branch is not there.
  const made = await runGit(["update-ref", ref, FIRST_COMMIT.oid, ""], { cwd, timeoutMs: LOCAL_TIMEOUT_MS });
  if (made.exitCode === 0) return true;
  return (await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeoutMs: LOCAL_TIMEOUT_MS })).exitCode === 0;
}

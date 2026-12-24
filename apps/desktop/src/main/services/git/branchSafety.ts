import { BRAND } from "../../../shared/brand";
import { runGit } from "./git";

export async function isOnBranch(cwd: string, branch: string | null): Promise<boolean> {
  const expected = branch?.trim().replace(/^refs\/heads\//, "");
  if (!expected) return false;
  const head = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeoutMs: 5_000 });
  return head.exitCode === 0 && head.stdout.trim() === expected;
}

/**
 * Whether the repository has the local branch `name`. Throws when git can't
 * say: it takes a branch it can't read for one that is not there, with only a
 * warning, and that branch may hold work.
 */
export async function hasLocalBranch(
  cwd: string,
  name: string,
  run: (args: string[], opts: { cwd: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }> = runGit,
): Promise<boolean> {
  const ref = `refs/heads/${name}`;
  const listed = await run(["for-each-ref", "--format=%(refname)", ref], { cwd, timeoutMs: 15_000 });
  if (listed.exitCode === 0 && listed.stdout.split(/\r?\n/).includes(ref)) return true;
  if (listed.exitCode !== 0 || listed.stderr.trim()) throw new Error(`${BRAND.NAME} couldn't read the branch ${name}.`);
  return false;
}

/**
 * Merging `ref` into `base` changes nothing: every change on it is there
 * already, as after a squash merge. Any failure (a conflict, a git without
 * `merge-tree --write-tree`) answers false, so the commits still count.
 */
export async function changesAlreadyIn(cwd: string, base: string, ref: string, timeoutMs: number): Promise<boolean> {
  const [merged, baseTree] = await Promise.all([
    runGit(["merge-tree", "--write-tree", base, ref], { cwd, timeoutMs }),
    runGit(["rev-parse", `${base}^{tree}`], { cwd, timeoutMs }),
  ]);
  if (merged.exitCode !== 0 || baseTree.exitCode !== 0) return false;
  const tree = merged.stdout.trim().split(/\r?\n/, 1)[0] ?? "";
  return tree.length > 0 && tree === baseTree.stdout.trim();
}

export function isNonFastForward(output: string): boolean {
  return /non-fast-forward|fetch first|rejected/i.test(output);
}

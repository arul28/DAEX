import { runGit } from "./git";

export async function isOnBranch(cwd: string, branch: string | null): Promise<boolean> {
  const expected = branch?.trim().replace(/^refs\/heads\//, "");
  if (!expected) return false;
  const head = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeoutMs: 5_000 });
  return head.exitCode === 0 && head.stdout.trim() === expected;
}

export function isNonFastForward(output: string): boolean {
  return /non-fast-forward|fetch first|rejected/i.test(output);
}

/**
 * The files a new lane's setup made or changed (a lockfile that an install
 * rewrote, a copied settings file), so the checks before a delete don't call
 * them the person's work. Only while a file is exactly as the setup left it:
 * any later edit counts again. The delete's saved copy still holds them all,
 * whatever this says.
 *
 * Written once, when the blocking steps of a new lane's setup end: nobody
 * works in the lane before that. Kept in the worktree's own git dir, so it
 * goes with the worktree and git never shows it.
 */
import fs from "node:fs";
import path from "node:path";
import { runGit } from "./git";

const RECORD_FILE = "daex-setup-files.json";
const TIMEOUT_MS = 60_000;
const MAX_FILES = 2_000;

async function recordPath(worktreePath: string): Promise<string | null> {
  const gitDir = await runGit(["rev-parse", "--absolute-git-dir"], { cwd: worktreePath, timeoutMs: 8_000 });
  return gitDir.exitCode === 0 && gitDir.stdout.trim() ? path.join(gitDir.stdout.trim(), RECORD_FILE) : null;
}

async function listFiles(worktreePath: string, args: string[]): Promise<string[] | null> {
  const listed = await runGit(["ls-files", "-z", ...args], { cwd: worktreePath, timeoutMs: TIMEOUT_MS });
  return listed.exitCode === 0 && !listed.stdoutTruncated ? listed.stdout.split("\0").filter(Boolean) : null;
}

/** Each file's content as git names it; null when git can't read one of them. */
async function hashFiles(worktreePath: string, files: readonly string[]): Promise<string[] | null> {
  if (files.length === 0) return [];
  // A name with a line break can't be asked for on stdin.
  if (files.some((file) => /[\r\n]/.test(file))) return null;
  const hashed = await runGit(["hash-object", "--no-filters", "--stdin-paths"], { cwd: worktreePath, timeoutMs: TIMEOUT_MS, stdin: `${files.join("\n")}\n` });
  const hashes = hashed.stdout.split(/\r?\n/).filter(Boolean);
  return hashed.exitCode === 0 && hashes.length === files.length ? hashes : null;
}

/** Records what the setup left, by the time each file changed. */
export async function recordSetupFiles(worktreePath: string, startedAtMs: number, endedAtMs: number): Promise<void> {
  const [target, modified, untracked] = await Promise.all([
    recordPath(worktreePath),
    listFiles(worktreePath, ["--modified", "--deduplicate"]),
    listFiles(worktreePath, ["--others", "--exclude-standard"]),
  ]);
  if (!target || !modified || !untracked) return;
  const changedInSetup = (file: string): boolean => {
    try {
      const stat = fs.lstatSync(path.join(worktreePath, file));
      return stat.isFile() && stat.ctimeMs >= startedAtMs && stat.ctimeMs <= endedAtMs;
    } catch {
      return false;
    }
  };
  const made = [...modified, ...untracked].filter(changedInSetup);
  if (made.length === 0 || made.length > MAX_FILES) return;
  const hashes = await hashFiles(worktreePath, made);
  if (!hashes) return;
  // Looked at again after the read: an edit that came in between is someone's work.
  const files = made.flatMap((file, index) => (changedInSetup(file) ? [[file, hashes[index]!] as const] : []));
  await fs.promises.writeFile(target, JSON.stringify({ files: Object.fromEntries(files) }), "utf8");
}

async function readRecord(worktreePath: string): Promise<Map<string, string>> {
  const target = await recordPath(worktreePath);
  if (!target) return new Map();
  try {
    const parsed = JSON.parse(await fs.promises.readFile(target, "utf8")) as { files?: Record<string, unknown> };
    return new Map(Object.entries(parsed.files ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    // No setup wrote one, or it can't be read: every file counts.
    return new Map();
  }
}

/**
 * The lines of `git status --porcelain=v1` that are not exactly what the
 * setup left. A staged change always counts. Git shows a new folder as one
 * line, so its files are looked at one by one.
 */
export async function withoutSetupFiles(worktreePath: string, lines: readonly string[]): Promise<string[]> {
  if (lines.length === 0) return [];
  const recorded = await readRecord(worktreePath);
  if (recorded.size === 0) return [...lines];
  const candidates: Array<{ line: string; files: string[] }> = [];
  for (const line of lines) {
    const name = /^(?:\?\?| M) ([^"].*)$/.exec(line)?.[1];
    if (!name) continue;
    const files = name.endsWith("/") ? await listFiles(worktreePath, ["--others", "--exclude-standard", "--", name]) : [name];
    if (files?.length && files.every((file) => recorded.has(file))) candidates.push({ line, files });
  }
  const files = candidates.flatMap((candidate) => candidate.files);
  const hashes = await hashFiles(worktreePath, files);
  if (!hashes) return [...lines];
  const asLeft = new Set(files.filter((file, index) => recorded.get(file) === hashes[index]));
  const setupLines = new Set(candidates.filter((candidate) => candidate.files.every((file) => asLeft.has(file))).map(({ line }) => line));
  return lines.filter((line) => !setupLines.has(line));
}

/** The latest lanes whose saved files came back and whose setup has not ended yet. */
const HELD_LANES = 4;
const restored = new Map<string, () => () => void>();

/**
 * A lane that comes back on a new computer has its own `.env` again before
 * its setup runs, and a setup writes a fresh one over it (an env file, a
 * copied path, a script). The lane's own are written once more at the end of
 * the setup's blocking steps, before anyone works in the lane. `atSetupStart`
 * says which: a file the person changed before that setup began is not one.
 */
export function holdRestoredFiles(worktreePath: string, atSetupStart: () => () => void): void {
  const key = path.resolve(worktreePath);
  restored.delete(key);
  restored.set(key, atSetupStart);
  if (restored.size > HELD_LANES) restored.delete(restored.keys().next().value!);
}

/** A setup with nothing to do is over. */
export function forgetRestoredFiles(worktreePath: string): void {
  restored.delete(path.resolve(worktreePath));
}

/** Called as a setup starts; the answer, as its blocking steps end, puts the files back. After a failed setup they are held for its next try. */
export function restoredFilesAtSetupStart(worktreePath: string): (ended: "ok" | "failed") => void {
  const key = path.resolve(worktreePath);
  const putBack = restored.get(key)?.();
  return (ended) => {
    if (ended === "ok") restored.delete(key);
    putBack?.();
  };
}

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { codedError } from "../../../shared/codedError";
import { isOnBranch } from "../git/branchSafety";
import { parsePorcelainZ } from "../git/daexAutoSaveService";
import { isIgnoredAutoSavePath } from "../git/gitHistorySafety";
import { runGit } from "../git/git";
import { GIT_ENGLISH_MESSAGES_ENV } from "../git/gitReadEnv";

export function dirtyFilesFromStatus(output: string): string[] {
  return parsePorcelainZ(output).map((entry) => entry.path).filter((file) => !isIgnoredAutoSavePath(file));
}

async function isWorktreeClean(cwd: string): Promise<boolean> {
  const status = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, timeoutMs: 15_000 });
  if (status.exitCode !== 0 || status.stdoutTruncated) return false;
  return dirtyFilesFromStatus(status.stdout).length === 0;
}

/**
 * Refuses `incoming` when it adds a path where the main checkout has an
 * ignored file. Only the added paths and their parent folders are looked up,
 * so the cost does not grow with `node_modules`. The disk does the lookup, so
 * a name that differs only by letter case or Unicode form counts where the
 * file system treats it as the same name.
 */
export async function checkIgnoredCollisions(cwd: string, branch: string, incoming: string): Promise<void> {
  if (!await isOnBranch(cwd, branch)) return;
  const paths = async (args: string[]) => {
    const result = await runGit(args, { cwd, timeoutMs: 30_000, maxOutputBytes: 128 * 1024 * 1024 });
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Cannot verify ignored files in the main checkout.");
    return result.stdout.split("\0").filter(Boolean);
  };
  const statOf = async (file: string) => {
    try {
      return await fs.promises.lstat(path.join(cwd, file), { bigint: true });
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  };
  const added = await paths(["diff", "--no-renames", "--name-only", "--diff-filter=A", "-z", "HEAD", incoming, "--"]);
  const parents = new Set<string>();
  for (const file of added) {
    for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) parents.add(file.slice(0, i));
  }
  const files: Array<{ file: string; stat: fs.BigIntStats }> = [];
  const directories: string[] = [];
  for (const [file, isParent] of [...[...parents].map((dir) => [dir, true] as const), ...added.map((name) => [name, false] as const)]) {
    const stat = await statOf(file);
    if (!stat) continue;
    if (!stat.isDirectory()) files.push({ file, stat });
    else if (!isParent) directories.push(file);
  }
  const refuse = (file: string) => {
    throw codedError("Move the ignored file '" + file + "' out of the main checkout before retrying. It would be overwritten.", "ignored_file_collision");
  };
  if (files.length > 0) {
    const fold = (file: string) => file.normalize("NFC").toLowerCase();
    const tracked = new Map<string, string[]>();
    for (const file of await paths(["ls-files", "-z"])) tracked.set(fold(file), [...(tracked.get(fold(file)) ?? []), file]);
    for (const { file, stat } of files) {
      // A tracked file under another spelling (a rename that changes letter case) is the same file on disk.
      let isTracked = false;
      for (const name of tracked.get(fold(file)) ?? []) {
        const other = name === file ? stat : await statOf(name);
        if (other && other.ino === stat.ino && other.dev === stat.dev) isTracked = true;
      }
      if (!isTracked) refuse(file);
    }
  }
  for (const directory of directories) {
    const inside = await paths(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", `:(icase,literal)${directory}`]);
    if (inside[0]) refuse(inside[0]);
  }
}

/** Hashes working files as Git would store them. A file Git can't read has no entry. */
async function hashWorkingFiles(cwd: string, files: readonly string[]): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  if (!files.length) return hashes;
  const quoted = (file: string) => (/^"|\n/.test(file)
    ? `"${file.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`
    : file);
  const result = await runGit(["hash-object", "--stdin-paths"], {
    cwd, timeoutMs: 60_000, stdin: files.map(quoted).join("\n") + "\n", maxOutputBytes: 32 * 1024 * 1024,
  });
  const lines = result.stdout.split(/\r?\n/).filter(Boolean);
  if (result.exitCode === 0 && lines.length === files.length) {
    files.forEach((file, index) => hashes.set(file, lines[index]!));
  } else if (files.length > 1) {
    // One unreadable file stops the whole batch.
    const half = Math.ceil(files.length / 2);
    for (const part of [files.slice(0, half), files.slice(half)]) {
      for (const [file, hash] of await hashWorkingFiles(cwd, part)) hashes.set(file, hash);
    }
  }
  return hashes;
}

/**
 * Puts back what a stopped fast-forward left in the working folder. Git keeps
 * HEAD and the index when it can't replace a file (open in another program on
 * Windows), but the files before and after it have the new version already.
 * Only a file that holds exactly the incoming version, or that Git removed, is
 * restored: an edit made in the meantime and an ignored file stay as they are.
 */
async function retryRestore<T>(file: string, operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EACCES", "EPERM", "EBUSY"].includes(code ?? "") || attempt >= 3) {
        throw codedError("Main checkout was only partially restored. Check '" + file + "' before retrying.", "primary_rollback_failed");
      }
      await new Promise((resolve) => setTimeout(resolve, 60 * 2 ** attempt));
    }
  }
}

async function restoreStoppedFastForward(cwd: string, incoming: string): Promise<{ restored: string[] }> {
  const list = await runGit(["diff", "--no-renames", "--raw", "--no-abbrev", "-z", "HEAD", incoming, "--"], {
    cwd, timeoutMs: 30_000, maxOutputBytes: 128 * 1024 * 1024,
  });
  if (list.exitCode !== 0 || list.stdoutTruncated) throw new Error("Cannot list the files the stopped merge changed.");
  const parts = list.stdout.split("\0");
  const changes: Array<{ file: string; status: string; sha: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, , , sha, status] = parts[i]!.split(" ");
    changes.push({ file: parts[i + 1]!, status: status ?? "", sha: sha ?? "" });
  }
  const statOf = (file: string) => retryRestore(file, async () => {
    try {
      return await fs.promises.lstat(path.join(cwd, file));
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  });
  const incomingFiles = [];
  for (const change of changes) {
    if (change.status !== "D" && (await statOf(change.file))?.isFile()) incomingFiles.push(change);
  }
  const hashes = await hashWorkingFiles(cwd, incomingFiles.map((change) => change.file));
  for (const change of changes) {
    if (change.status === "D" || !(await statOf(change.file))?.isSymbolicLink()) continue;
    const target = Buffer.from(await retryRestore(change.file, () => fs.promises.readlink(path.join(cwd, change.file))), "utf8");
    hashes.set(change.file, crypto.createHash(change.sha.length === 64 ? "sha256" : "sha1")
      .update(`blob ${target.length}\0`).update(target).digest("hex"));
  }
  const written = changes.filter((change) => change.status !== "D" && hashes.get(change.file) === change.sha);
  const restored: string[] = [];
  for (const { file } of written.filter((change) => change.status === "A")) {
    await retryRestore(file, () => fs.promises.rm(path.join(cwd, file), { force: true }));
    restored.push(file);
    // The folders the merge made for it. `rmdir` refuses one that holds anything.
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
      if (!await fs.promises.rmdir(path.join(cwd, dir)).then(() => true, () => false)) break;
    }
  }
  const back: string[] = [];
  for (const change of changes) {
    if (change.status !== "A" && (written.includes(change) || !await statOf(change.file))) back.push(change.file);
  }
  for (const file of back) {
    await retryRestore(file, async () => {
      const checkout = await runGit(["checkout-index", "--force", "-z", "--stdin"], { cwd, timeoutMs: 60_000, stdin: file + "\0" });
      if (checkout.exitCode !== 0) throw Object.assign(new Error("Checkout failed"), { code: "EBUSY" });
    });
    restored.push(file);
  }
  const status = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, timeoutMs: 30_000 });
  const dirty = dirtyFilesFromStatus(status.stdout)[0];
  if (status.exitCode !== 0 || status.stdoutTruncated || dirty) {
    throw codedError("Could not verify restoration of '" + (dirty ?? restored[0] ?? "main") + "'. Check the main checkout.", "primary_rollback_failed");
  }
  return { restored };
}

const LOCKED_PATH_PATTERN = /unable to (?:unlink(?: old)?|create(?: file)?|write(?: file)?|stat just-written file|checkout) '?(.+?)'?(?:: | \(|$)/m;

/** Fast-forwards the clean main checkout, or leaves it as it was and names the file that blocked it. */
async function fastForwardPrimary(cwd: string, commitSha: string): Promise<{ ok: boolean; lockedPath: string | null }> {
  const ff = await runGit(["merge", "--no-overwrite-ignore", "--ff-only", commitSha], {
    cwd, timeoutMs: 120_000, env: GIT_ENGLISH_MESSAGES_ENV,
  }).catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }));
  if (ff.exitCode === 0) return { ok: true, lockedPath: null };
  const head = await runGit(["rev-parse", "HEAD"], { cwd, timeoutMs: 10_000 });
  if (head.exitCode === 0 && head.stdout.trim() === commitSha) return { ok: true, lockedPath: null };
  const { restored } = await restoreStoppedFastForward(cwd, commitSha);
  return { ok: false, lockedPath: LOCKED_PATH_PATTERN.exec(ff.stderr)?.[1] ?? restored[0] ?? null };
}

export async function tryFastForwardPrimary(
  projectRoot: string,
  defaultBranch: string,
  commitSha: string,
): Promise<{ primaryUpdated: boolean; primaryNeedsUpdate: boolean; primaryLockedPath?: string }> {
  const onBranch = await isOnBranch(projectRoot, defaultBranch);
  if (!onBranch) {
    return { primaryUpdated: false, primaryNeedsUpdate: false };
  }
  const clean = await isWorktreeClean(projectRoot);
  if (!clean) {
    return { primaryUpdated: false, primaryNeedsUpdate: true };
  }
  // The merge is on the remote already, so a locked file only leaves this checkout behind.
  const ff = await fastForwardPrimary(projectRoot, commitSha);
  return ff.ok
    ? { primaryUpdated: true, primaryNeedsUpdate: false }
    : { primaryUpdated: false, primaryNeedsUpdate: true, ...(ff.lockedPath ? { primaryLockedPath: ff.lockedPath } : {}) };
}

export async function updateLocalDefaultBranchRef(
  projectRoot: string,
  defaultBranch: string,
  newSha: string,
  expectedOldSha: string,
): Promise<{ updated: boolean; primaryUpdated: boolean; primaryNeedsUpdate: boolean }> {
  const onBranch = await isOnBranch(projectRoot, defaultBranch);
  if (onBranch) {
    const clean = await isWorktreeClean(projectRoot);
    if (!clean) {
      throw codedError(
        `Main checkout has uncommitted changes on '${defaultBranch}'. Commit or stash them before merging.`,
        "primary_dirty",
      );
    }
    const ff = await fastForwardPrimary(projectRoot, newSha);
    if (ff.lockedPath) {
      throw codedError(
        `Another program is using '${ff.lockedPath}' in the main checkout. Close it, then try again. Nothing was changed.`,
        "primary_locked",
      );
    }
    if (!ff.ok) {
      return { updated: false, primaryUpdated: false, primaryNeedsUpdate: false };
    }
    return { updated: true, primaryUpdated: true, primaryNeedsUpdate: false };
  }
  const worktrees = await runGit(["worktree", "list", "--porcelain"], { cwd: projectRoot, timeoutMs: 10_000 });
  if (worktrees.exitCode !== 0 || worktrees.stdoutTruncated) throw new Error("Cannot verify the checked-out branches.");
  if (worktrees.stdout.split(/\r?\n/).includes(`branch refs/heads/${defaultBranch}`)) {
    throw codedError(`'${defaultBranch}' is checked out in another worktree. Switch that checkout before merging.`, "branch_checked_out");
  }
  const upd = await runGit(
    ["update-ref", `refs/heads/${defaultBranch}`, newSha, expectedOldSha],
    { cwd: projectRoot, timeoutMs: 10_000 },
  );
  return { updated: upd.exitCode === 0, primaryUpdated: false, primaryNeedsUpdate: false };
}

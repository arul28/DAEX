import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { runGitOrThrow } from "../git/git";
import { GIT_TREE_WRITE_TIMEOUT_MS } from "../git/gitTimeouts";
import { AdeExpectedError } from "../../../shared/expectedError";
import { nonAsarFs } from "../shared/nonAsarFs";
import { pathsEqual } from "../shared/pathCompare";
import { removeTreeOffProcess } from "../shared/removeTreeOffProcess";
import { sameFolder } from "../shared/sameFolder";
import {
  deletingTrashName,
  isInUseError,
  removeTrashInBackground,
  sweepDeletingTrash,
} from "../shared/deletingTrash";
import { reapLaneFolderProcesses } from "../processes/laneFolderProcessReaper";
import { BRAND } from "../../../shared/brand";

/**
 * Removing lane folders: the delete-with-recovery every lane removal uses,
 * and the rename-aside steps lane delete (every platform) and Archive &
 * Reclaim (Windows) share: wait for the folder to be let go, move it aside,
 * have git drop its record, remove the trash in the background.
 */

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

function realpathNativeAsync(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    nonAsarFs.realpath.native(target, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

async function checkExpectedRealPath(
  targetPath: string,
  expectedRealPath: string | undefined,
): Promise<"ok" | "missing" | "transient"> {
  if (!expectedRealPath) return "ok";
  let real: string;
  try {
    real = await realpathNativeAsync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "transient";
  }
  if (!pathsEqual(real, expectedRealPath)) {
    throw Object.assign(new Error(`Could not remove ${targetPath}: The folder moved after it was checked.`), { code: "ECHANGED" });
  }
  return "ok";
}

async function makeTreeWritableForRemoval(
  targetPath: string,
  expectedRealPath?: string,
): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await nonAsarFs.promises.lstat(targetPath);
  } catch {
    return;
  }

  if (stat.isSymbolicLink()) return;
  if ((await checkExpectedRealPath(targetPath, expectedRealPath)) !== "ok") return;

  try {
    await nonAsarFs.promises.chmod(targetPath, stat.mode | 0o700);
  } catch {
    // Best effort. The following rm will surface any remaining failure.
  }

  if (!stat.isDirectory()) return;

  let entries: fs.Dirent[];
  try {
    entries = await nonAsarFs.promises.readdir(targetPath, { withFileTypes: true });
  } catch (error) {
    if (!isPermissionError(error)) return;
    if ((await checkExpectedRealPath(targetPath, expectedRealPath)) !== "ok") return;
    try {
      await nonAsarFs.promises.chmod(targetPath, stat.mode | 0o700);
    } catch {
      return;
    }
    if ((await checkExpectedRealPath(targetPath, expectedRealPath)) !== "ok") return;
    try {
      entries = await nonAsarFs.promises.readdir(targetPath, { withFileTypes: true });
    } catch {
      return;
    }
  }

  const dirs: fs.Dirent[] = [];
  const files: fs.Dirent[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) files.push(entry);
    else dirs.push(entry);
  }

  if (files.length > 0) {
    // Batch-lstat regular files first, skip symlinks and already-writable files, then verify the
    // directory realpath once immediately before calling `chmod` so a swap during `lstat` cannot
    // clear read-only flags on an outside target.
    const fileTargets = (
      await Promise.all(
        files.map(async (entry) => {
          const filePath = path.join(targetPath, entry.name);
          let fileStat: fs.Stats;
          try {
            fileStat = await nonAsarFs.promises.lstat(filePath);
          } catch {
            return null;
          }
          if (fileStat.isSymbolicLink() || (fileStat.mode & 0o200) !== 0) return null;
          return { filePath, mode: fileStat.mode };
        }),
      )
    ).filter((item): item is { filePath: string; mode: number } => item !== null);
    if (fileTargets.length > 0) {
      if ((await checkExpectedRealPath(targetPath, expectedRealPath)) !== "ok") return;
      await Promise.all(
        fileTargets.map(async ({ filePath, mode }) => {
          try {
            await nonAsarFs.promises.chmod(filePath, mode | 0o700);
          } catch {
            // Best effort. The following rm will surface any remaining failure.
          }
        }),
      );
    }
  }

  await Promise.all(
    dirs.map((entry) =>
      makeTreeWritableForRemoval(
        path.join(targetPath, entry.name),
        expectedRealPath ? path.join(expectedRealPath, entry.name) : undefined,
      ),
    ),
  );
}

/** Each attempt's child already retries a held file for ~9 s (see removeTreeOffProcess). */
const WORKTREE_REMOVE_ATTEMPTS = 3;
const WORKTREE_REMOVE_RETRY_MS = 250;

/**
 * Remove a worktree directory, recovering from read-only files and — on
 * Windows — handles a just-killed git (or an indexer/AV scanner) still holds:
 * those fail with EBUSY/EPERM/EACCES until the handle closes, so retry on a
 * bounded schedule instead of failing the cleanup outright.
 *
 * Every attempt runs in a separate process (see removeTreeOffProcess): a lane
 * folder can hold hundreds of thousands of files, and a removal that stopped
 * at one held file can leave most of them, so even a retry here would stall
 * every other file operation in this process.
 */
export async function removeWorktreeDirectoryWithRecovery(
  targetPath: string,
  options?: { expectedRealPath?: string },
): Promise<void> {
  const expectedRealPath = options?.expectedRealPath;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await removeTreeOffProcess(targetPath, options);
      return;
    } catch (error) {
      if (!isInUseError(error) || attempt >= WORKTREE_REMOVE_ATTEMPTS) throw error;
      if (isPermissionError(error)) {
        const state = await checkExpectedRealPath(targetPath, expectedRealPath);
        if (state === "missing") return;
        if (state === "ok") {
          await makeTreeWritableForRemoval(targetPath, expectedRealPath);
        }
      }
      if (attempt > 1 || !isPermissionError(error)) {
        await new Promise((resolve) => setTimeout(resolve, WORKTREE_REMOVE_RETRY_MS));
      }
    }
  }
}

/**
 * Remove a checkout nobody keeps (a failed create, an orphan): its folder, and
 * Git's record of it alone, locked or not.
 *
 * On Windows `git worktree remove` never gets a folder that exists: Git for
 * Windows follows a junction in it (a linked `node_modules`) and empties what
 * it points to. Given a folder that is gone it only drops the record and,
 * unlike `git worktree prune`, keeps the record of every other worktree whose
 * folder is missing right now (one on an unplugged drive).
 */
export async function removeWorktreeCheckout(target: string, projectRoot: string): Promise<void> {
  const git = (args: string[], timeoutMs = 30_000) => runGitOrThrow(["worktree", ...args], { cwd: projectRoot, timeoutMs });
  // Read first: the delete can take the folder's `.git` pointer and then stop.
  const record = findOwnWorktreeRecord(target, projectRoot);
  if (process.platform !== "win32") {
    try {
      await git(["remove", "--force", "--force", target], GIT_TREE_WRITE_TIMEOUT_MS);
      if (!fs.existsSync(target)) return;
    } catch {
      // Not a worktree (any more).
    }
    // What is left of the folder goes below.
  }
  try {
    await removeWorktreeDirectoryWithRecovery(target);
  } catch (error) {
    // A file is still held open. Drop the record of the half-deleted folder, so its branch is free.
    await git(["unlock", target]).catch(() => undefined);
    if (record) await removeWorktreeRecord(record);
    throw error;
  }
  // It also fails when Git has no record, which is the state wanted here.
  await git(["remove", "--force", "--force", target]).catch((error: unknown) => {
    if (record && fs.existsSync(record)) throw error;
  });
}

/** A lane folder renamed aside (see `shared/deletingTrash`), removed without waiting. */
export function removeLaneTrashInBackground(
  trashPath: string,
  logger: Pick<Logger, "info" | "warn">,
  options?: { expectedRealPath?: string },
): void {
  removeTrashInBackground(trashPath, {
    remove: (resolved) => removeWorktreeDirectoryWithRecovery(resolved, options),
    logger,
    events: { done: "lane.delete.background_remove_done", failed: "lane.delete.background_remove_failed" },
  });
}

/** Finish removing renamed-aside lane folders an earlier run did not get to. */
export function sweepLaneDeletingTrash(parentDir: string, logger: Pick<Logger, "info" | "warn">, accept?: (name: string) => boolean): Promise<void> {
  return sweepDeletingTrash(parentDir, {
    accept,
    // A folder Git still has metadata for was never pruned — its move back
    // failed, or Git kept a locked worktree. That checkout is not trash.
    keep: async (trashPath) => await gitAdminDirStillExists(trashPath) && !(await recordTakenByNewerCheckout(trashPath)),
    removeInBackground: (trashPath) => {
      void reapLaneFolderProcesses(trashPath, { logger })
        .catch((error) => {
          logger.warn("lane.delete.trash_process_reap_failed", {
            trashPath,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => removeLaneTrashInBackground(trashPath, logger));
    },
  });
}

/**
 * A brain that stopped while it removed a deleted lane's folder left the rest
 * of it, renamed aside. Notes what is in these folders now and, `delayMs`
 * later, removes such leftovers among it: never a folder a delete moved aside
 * since, which that delete finishes (or the spare pool takes). One folder
 * after the other, so a drive that doesn't answer holds one read, not all of
 * them. Returns what cancels it.
 */
export function sweepLaneTrashLeftBefore(parentDirs: readonly string[], delayMs: number, logger: Pick<Logger, "info" | "warn">): () => void {
  let cancelled = false;
  let lastRead: Promise<unknown> = Promise.resolve();
  const left = [...new Set(parentDirs.map((parentDir) => path.resolve(parentDir)))].map((dir) => {
    const names: Promise<ReadonlySet<string>> = lastRead
      .then(() => nonAsarFs.promises.readdir(dir))
      .then((found) => new Set(found), () => new Set<string>());
    lastRead = names;
    return { dir, names };
  });
  const timer = setTimeout(() => void (async () => {
    for (const { dir, names } of left) {
      // A slow drive can still be reading.
      const before = await names;
      if (cancelled) return;
      await sweepLaneDeletingTrash(dir, logger, (name) => before.has(name));
    }
  })().catch((error: unknown) => {
    logger.warn("lane.delete.trash_sweep_failed", { error: error instanceof Error ? error.message : String(error) });
  }), delayMs);
  timer.unref?.();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}

export async function gitAdminDirStillExists(checkoutPath: string): Promise<boolean> {
  let pointer: string;
  try {
    pointer = await fs.promises.readFile(path.join(checkoutPath, ".git"), "utf8");
  } catch (error) {
    // No `.git` at all is the pruned case. Anything else (a `.git` directory,
    // an unreadable file) is not something to sweep.
    return (error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT";
  }
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
  if (!gitdir) return true;
  return fs.existsSync(path.resolve(checkoutPath, gitdir));
}

/**
 * Whether the record this trash folder points at is a newer checkout's: Git
 * gives a checkout made again in the old place the record name the old one had.
 */
async function recordTakenByNewerCheckout(trashPath: string): Promise<boolean> {
  const adminDirOf = async (folder: string): Promise<string | null> => {
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(path.join(folder, ".git"), "utf8"))?.[1];
    return gitdir ? path.resolve(folder, gitdir) : null;
  };
  try {
    const adminDir = await adminDirOf(trashPath);
    if (!adminDir) return false;
    const recorded = path.resolve(adminDir, (await fs.promises.readFile(path.join(adminDir, "gitdir"), "utf8")).trim());
    const holder = path.dirname(recorded);
    return !sameFolder(holder, trashPath) && sameFolder(await adminDirOf(holder), adminDir);
  } catch {
    return false;
  }
}

/**
 * A lane folder something on this computer still holds open (an editor, a
 * dev server, Defender, an agent CLI that has not exited yet). Nothing was
 * removed; the reclaim is recorded as kept and tried again later, without an
 * error for the person.
 */
/**
 * A reclaim refused because the lane has work saved nowhere else (uncommitted
 * files, commits no remote has) and nobody confirmed losing it. The cleanup's
 * retry stops on this and waits for a person, instead of trying every tick.
 */
export class LaneUnsavedWorkError extends AdeExpectedError {
  // No `name` of its own: Electron prints it into the message a window shows.
  constructor(message: string) {
    super(message, "user");
  }
}

export class LaneFolderBusyError extends Error {
  constructor(message = `Some files in this lane are still in use. ${BRAND.NAME} kept the folder and will try again later.`) {
    super(message);
    this.name = "LaneFolderBusyError";
  }
}

/** How long a reclaim waits for the lane's own processes to let go of its folder. */
const FOLDER_RELEASE_WAIT_MS = 20_000;
const FOLDER_RELEASE_POLL_MS = 500;

/**
 * Move a lane folder out of its place once nothing holds it.
 *
 * On Windows this waits: Windows refuses to rename a folder while any
 * process has a file open in it or works inside it, and the refusal changes
 * nothing. So the rename is both the wait for the lane's chats, terminals and
 * agent CLIs (`claude.exe`, `codex.exe` and their MCP children) to finish
 * exiting after archive stopped them, and the check that nothing outside ADE
 * is using the folder. Deleting in place instead stops partway at the first
 * held file and leaves half a checkout, which git may then stop listing.
 *
 * Elsewhere a rename succeeds while files are open, so callers pass
 * `waitMs: 0`. Returns the new path, a `.ade-deleting-` name beside the
 * original that the trash sweeps finish if this process stops first. Throws
 * {@link LaneFolderBusyError} when the folder is still held at the deadline.
 */
export async function moveLaneFolderAsideWhenReleased(
  target: string,
  options: { waitMs?: number; beforeRename?: () => Promise<void> } = {},
): Promise<string> {
  const trashPath = path.join(path.dirname(target), deletingTrashName(path.basename(target)));
  const deadline = Date.now() + (options.waitMs ?? FOLDER_RELEASE_WAIT_MS);
  for (;;) {
    // A busy folder may have changed while waiting for a handle to close.
    if (options.beforeRename) await options.beforeRename();
    try {
      await fs.promises.rename(target, trashPath);
      return trashPath;
    } catch (error) {
      if (!isInUseError(error)) throw error;
      if (Date.now() >= deadline) throw new LaneFolderBusyError();
      await new Promise((resolve) => setTimeout(resolve, FOLDER_RELEASE_POLL_MS));
    }
  }
}

/**
 * Turn a rename aside into a removal. Moves the worktree folder
 * aside (`moveAside`; null when it could not, with nothing changed), drops
 * git's record of it, and confirms git no longer lists it. When git kept the
 * record (a locked worktree, a failed drop, or no way to tell), the folder
 * goes back where it was so it stays a working checkout.
 *
 * Returns the trash path, which the caller removes; or a null trash path with
 * the folder in its place, and `keptReason` when it had been moved and came
 * back. Throws when the folder could not be moved back.
 */
export async function moveWorktreeAsideAndUnregister(
  target: string,
  opts: {
    moveAside: (target: string) => Promise<string | null>;
    /** Drop git's record of `target` alone. Null when it is gone, else why it was kept. */
    dropRecord: () => Promise<string | null>;
    /** Whether git still lists `target` as a worktree; null when it could not tell. */
    isListed: () => Promise<boolean | null>;
  },
): Promise<{ trashPath: string; keptReason?: undefined } | { trashPath: null; keptReason?: string }> {
  const trashPath = await opts.moveAside(target);
  if (!trashPath) return { trashPath: null };
  let keptReason: string | null = null;
  try {
    keptReason = await opts.dropRecord();
    if (keptReason === null) {
      const listed = await opts.isListed();
      // Unknown counts as listed: the folder goes back.
      if (listed !== false) keptReason = "Git kept its record of this worktree.";
    }
  } catch (error) {
    keptReason = error instanceof Error ? error.message : String(error);
  }
  if (keptReason === null) return { trashPath };
  try {
    await fs.promises.rename(trashPath, target);
  } catch (restoreError) {
    throw new Error(
      `${BRAND.NAME} moved the lane folder to ${trashPath} and could not move it back: ${
        restoreError instanceof Error ? restoreError.message : String(restoreError)
      }`,
    );
  }
  return { trashPath: null, keptReason };
}

/** The git common dir of the repository whose work tree is `projectRoot`, read from disk; null when not laid out as git lays it out. */
function projectGitCommonDir(projectRoot: string): string | null {
  const dotGit = path.join(projectRoot, ".git");
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
    // The project is itself a linked worktree: its record names the common dir.
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
    if (!gitdir) return null;
    const adminDir = path.resolve(projectRoot, gitdir);
    return path.resolve(adminDir, fs.readFileSync(path.join(adminDir, "commondir"), "utf8").trim());
  } catch {
    return null;
  }
}

/**
 * Git's record of one linked worktree of this project (`<common dir>/worktrees/<id>`),
 * found from the folder's own `.git` pointer. It must sit under the
 * project's own common dir and point back at `folder`: the pointer is a file
 * anyone in the lane can rewrite, and it must never lead to another
 * repository's record. Null when the folder is not laid out that way.
 */
export function findOwnWorktreeRecord(folder: string, projectRoot: string): string | null {
  try {
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(folder, ".git"), "utf8"))?.[1];
    if (!gitdir) return null;
    const adminDir = path.resolve(folder, gitdir);
    const commonDir = projectGitCommonDir(projectRoot);
    if (!commonDir || !pathsEqual(fs.realpathSync.native(path.dirname(adminDir)), fs.realpathSync.native(path.join(commonDir, "worktrees")))) {
      return null;
    }
    const recorded = fs.readFileSync(path.join(adminDir, "gitdir"), "utf8").trim();
    const recordedFolder = path.dirname(path.resolve(adminDir, recorded));
    return pathsEqual(fs.realpathSync.native(recordedFolder), fs.realpathSync.native(folder)) ? adminDir : null;
  } catch {
    return null;
  }
}

/**
 * Drop one worktree's record (from `findOwnWorktreeRecord`) after its folder
 * was moved aside: what `git worktree prune` does for it alone. A whole
 * `git worktree prune` also drops every other worktree whose folder is
 * missing at that moment (one the user is moving, an unplugged drive), and
 * the lane reconcile then drops those lanes. Null when the record is gone,
 * else why it was kept (locked, or it could not be removed).
 */
export async function removeWorktreeRecord(adminDir: string): Promise<string | null> {
  if (fs.existsSync(path.join(adminDir, "locked"))) return "Git has this worktree locked.";
  try {
    await fs.promises.rm(adminDir, { recursive: true, force: true, maxRetries: 3 });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Git's own refusals for `git worktree remove --force`, checked by ADE where
 * ADE removes the files itself (Windows): a locked worktree is never removed,
 * and submodules only with the person's confirmation that work may be lost
 * (`forceDirty`, which also covers uncommitted files). Null when it may go.
 */
export async function worktreeRemovalRefusal(checkoutPath: string, forceDirty: boolean): Promise<string | null> {
  let pointer: string;
  try {
    pointer = await fs.promises.readFile(path.join(checkoutPath, ".git"), "utf8");
  } catch {
    return null;
  }
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
  if (!gitdir) return null;
  const adminDir = path.resolve(checkoutPath, gitdir);
  if (fs.existsSync(path.join(adminDir, "locked"))) {
    return "Git has this lane's worktree locked. Unlock it (git worktree unlock) and try again.";
  }
  if (!forceDirty && (fs.existsSync(path.join(adminDir, "modules")) || fs.existsSync(path.join(checkoutPath, ".gitmodules")))) {
    return "This lane has submodules. Confirm that their changes may be lost.";
  }
  return null;
}

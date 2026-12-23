import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import type { Logger } from "../logging/logger";
import { runGit } from "../git/git";
import { nonAsarFs } from "../shared/nonAsarFs";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { normalizeDepRootRelPath } from "./depTreeManifest";
import type { SpareSlotMeta } from "./hotSparePool";
import { removeLaneTrashInBackground } from "./laneFolderRemoval";

/**
 * Cross-platform filesystem, atomic lock, Windows Hidden-`.git`, and CoW-clone
 * primitives for the local hot-spare worktree pool.
 */

export const HOT_SPARE_POOL_DIR_NAME = ".spare-pool";
export const STALE_CLAIM_LOCK_MS = 5 * 60 * 1000;
const WINDOWS_RENAME_INITIAL_DELAY_MS = 25;
const WINDOWS_RENAME_MAX_DELAY_MS = 500;
const WINDOWS_RENAME_MAX_TOTAL_MS = 2_000;

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function gitPathSlash(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

export function safeRealpathSync(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * True if `candidatePath` is `.spare-pool` itself or any path nested inside it
 * under either the raw or canonical spelling of `worktreesDir`.
 */
export function isPathInsideHotSparePool(
  candidatePath: string,
  worktreesDir: string,
  canonicalWorktreesDir?: string,
): boolean {
  const normCandidate = path.resolve(candidatePath);
  const canonCandidate = safeRealpathSync(normCandidate);
  const poolRoots = Array.from(
    new Set(
      [
        path.join(path.resolve(worktreesDir), HOT_SPARE_POOL_DIR_NAME),
        canonicalWorktreesDir
          ? path.join(path.resolve(canonicalWorktreesDir), HOT_SPARE_POOL_DIR_NAME)
          : path.join(safeRealpathSync(worktreesDir), HOT_SPARE_POOL_DIR_NAME),
      ].map((p) => path.resolve(p)),
    ),
  );

  for (const poolRoot of poolRoots) {
    if (
      pathsEqual(normCandidate, poolRoot) ||
      pathsEqual(canonCandidate, poolRoot) ||
      isPathInside(normCandidate, poolRoot) ||
      isPathInside(canonCandidate, poolRoot)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Windows-Hidden-file-safe `.git` pointer writer.
 *
 * Git for Windows sets the Hidden attribute on worktree `.git` files
 * (`core.hideDotFiles = dotGitOnly`), causing `fs.writeFileSync` (O_CREAT|O_TRUNC)
 * to fail with EPERM. Opening with `'r+'`, calling `ftruncateSync(fd, 0)`, and
 * writing at offset 0 succeeds cleanly on Hidden files across all platforms.
 */
export function writeDotGitFileSafe(dotGitPath: string, content: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dotGitPath, "r+");
    fs.ftruncateSync(fd, 0);
    const bytes = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      fs.writeFileSync(dotGitPath, content, "utf8");
      return;
    }
    throw error;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function isRetryableWindowsRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * Rename `src` to `dst` using atomic `fs.renameSync` (NEVER PowerShell
 * `Move-Item`). On Windows, retries transient `EPERM`/`EBUSY`/`EACCES` with
 * exponential backoff (25 ms -> 500 ms, capped at 2 s total).
 */
export async function renameWithWindowsRetry(
  src: string,
  dst: string,
  options: {
    platform?: NodeJS.Platform;
    maxTotalMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    renameSyncFn?: (s: string, d: string) => void;
    sleepFn?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const isWin = (options.platform ?? process.platform) === "win32";
  const renameFn = options.renameSyncFn ?? fs.renameSync;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const maxTotalMs = options.maxTotalMs ?? WINDOWS_RENAME_MAX_TOTAL_MS;
  const maxDelayMs = options.maxDelayMs ?? WINDOWS_RENAME_MAX_DELAY_MS;
  let delayMs = options.initialDelayMs ?? WINDOWS_RENAME_INITIAL_DELAY_MS;
  let elapsedMs = 0;

  for (;;) {
    try {
      renameFn(src, dst);
      return;
    } catch (error) {
      if (!isWin || !isRetryableWindowsRenameError(error)) {
        throw error;
      }
      if (elapsedMs >= maxTotalMs) {
        throw error;
      }
      const waitMs = Math.min(delayMs, maxTotalMs - elapsedMs);
      await sleepFn(waitMs);
      elapsedMs += waitMs;
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function acquireExclusiveLockFile(
  lockPath: string,
  payload: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockPath, "wx");
    fs.writeSync(fd, JSON.stringify(payload));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // On Windows, a concurrent `open(lockPath, "wx")` against a delete-pending
    // lock name can report EBUSY/EPERM/EACCES instead of EEXIST.
    if (code === "EEXIST" || (platform === "win32" && (code === "EBUSY" || code === "EPERM" || code === "EACCES"))) {
      return false;
    }
    throw error;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function isLockFileStale(lockPath: string, maxAgeMs: number): boolean {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return true;
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; claimedAt?: unknown };
    if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
      return true;
    }
    if (typeof parsed.claimedAt === "string") {
      const ts = Date.parse(parsed.claimedAt);
      if (Number.isFinite(ts) && Date.now() - ts > maxAgeMs) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function defaultGetFreeDiskBytes(dirPath: string): Promise<number | null> {
  try {
    let probeDir = dirPath;
    while (!fs.existsSync(probeDir)) {
      const parent = path.dirname(probeDir);
      if (parent === probeDir) break;
      probeDir = parent;
    }
    const stat = await fs.promises.statfs(probeDir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

export async function stopWorktreeFsmonitorBestEffort(
  worktreePath: string,
  platform: NodeJS.Platform,
): Promise<void> {
  if (platform !== "win32") return;
  if (!fs.existsSync(worktreePath)) return;
  try {
    await runGit(["-c", "core.fsmonitor=false", "fsmonitor--daemon", "stop"], {
      cwd: worktreePath,
      timeoutMs: 3_000,
    });
  } catch {
    // Best-effort: daemon may not be running.
  }
}

export function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

/** The name of a slot: the pool gives one to each spare. */
export function isSpareSlotId(slotId: string): boolean {
  return /^spare-[0-9a-f]{8}$/.test(slotId);
}

/**
 * The slot file of `slotId`, or null when it does not describe a slot of this
 * pool. The pool moves and deletes the folders that a slot file names, so each
 * name must be one that the pool gives: the slot is the one the file is named
 * after, the git record belongs to that slot, and each dependency folder is a
 * path below the slot.
 */
export function readSpareSlotMeta(slotsDir: string, slotId: string): SpareSlotMeta | null {
  if (!isSpareSlotId(slotId)) return null;
  const meta = readJsonFileSafe<Partial<SpareSlotMeta>>(path.join(slotsDir, `${slotId}.meta.json`));
  if (!meta || meta.version !== 1 || meta.slotId !== slotId) return null;
  if (typeof meta.state !== "string" || typeof meta.baseSha !== "string") return null;
  if (typeof meta.createdAt !== "string" || typeof meta.lastUsedAt !== "string") return null;
  // `git worktree add` names its record after the folder and adds a number when the name is taken.
  if (typeof meta.gitWorktreeId !== "string") return null;
  if (!new RegExp(`^(?:ade-)?${slotId}\\d*$`).test(meta.gitWorktreeId)) return null;
  if (!Array.isArray(meta.depRoots)) return null;
  if (!meta.depRoots.every((root) => typeof root === "string" && normalizeDepRootRelPath(root) === root)) return null;
  if (!meta.lockfileHashes || typeof meta.lockfileHashes !== "object") return null;
  if (meta.depManifestFile !== undefined && meta.depManifestFile !== `${slotId}.dep-manifest.json`) return null;
  return meta as SpareSlotMeta;
}

/**
 * Whether the pool is a real folder with real folders in it, in the project's
 * own `worktrees`. A link leads to a folder that is not the pool's, and the
 * pool deletes what its folders hold.
 */
export function isHotSparePoolInPlace(projectRoot: string, poolRoot: string): boolean {
  const worktreesDir = path.dirname(poolRoot);
  try {
    // Before the first lane there is no `worktrees` yet: then the folder that gets it decides.
    const parent = [worktreesDir, path.dirname(worktreesDir)]
      .find((dir) => fs.lstatSync(dir, { throwIfNoEntry: false }));
    if (parent && !isAtOwnPlace(projectRoot, parent)) return false;
    if (fs.lstatSync(poolRoot).isSymbolicLink()) return false;
    return !fs.readdirSync(poolRoot, { withFileTypes: true }).some((entry) => entry.isSymbolicLink());
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

export function isAlreadyExistsBranchError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /branch named ['"].+['"] already exists/i.test(msg);
}

export function lockfileHashesMatch(
  expected: Record<string, string>,
  actual: Record<string, string>,
): boolean {
  const expectedKeys = Object.keys(expected);
  const actualKeys = Object.keys(actual);
  if (expectedKeys.length === 0 || expectedKeys.length !== actualKeys.length) return false;
  for (const key of expectedKeys) {
    if (expected[key] !== actual[key]) return false;
  }
  return true;
}

export async function cloneEntryPreservingSymlinks(srcPath: string, dstPath: string): Promise<void> {
  const stat = await nonAsarFs.promises.lstat(srcPath);
  if (stat.isSymbolicLink()) {
    const linkTarget = await nonAsarFs.promises.readlink(srcPath);
    await nonAsarFs.promises.symlink(linkTarget, dstPath);
    return;
  }
  if (stat.isDirectory()) {
    await nonAsarFs.promises.mkdir(dstPath, { recursive: true });
    for (const entry of await nonAsarFs.promises.readdir(srcPath)) {
      await cloneEntryPreservingSymlinks(path.join(srcPath, entry), path.join(dstPath, entry));
    }
    return;
  }
  await nonAsarFs.promises.copyFile(srcPath, dstPath, fs.constants.COPYFILE_FICLONE);
  if (process.platform !== "win32") {
    await nonAsarFs.promises.chmod(dstPath, stat.mode & 0o777);
  }
}

export async function cloneWorktreeTreeCow(
  srcRoot: string,
  dstRoot: string,
  _platform: NodeJS.Platform,
): Promise<void> {
  // Clone ONLY git-tracked files so `.gitignore`d secrets (`.env`), build
  // outputs, `node_modules`, and `.ade/ade.db`/`.ade/worktrees` are never
  // copied from the source checkout into a hot spare.
  const trackedRes = await runGit(["ls-files", "-z"], {
    cwd: srcRoot,
    timeoutMs: 30_000,
  });
  if (trackedRes.exitCode !== 0) {
    throw new Error(`git ls-files -z failed: ${(trackedRes.stderr || trackedRes.stdout).trim()}`);
  }

  await nonAsarFs.promises.mkdir(dstRoot, { recursive: true });
  const createdDirs = new Set<string>([dstRoot]);
  const ensureParentDir = async (dstFile: string): Promise<void> => {
    const parent = path.dirname(dstFile);
    if (createdDirs.has(parent)) return;
    await nonAsarFs.promises.mkdir(parent, { recursive: true });
    let cur = parent;
    while (!createdDirs.has(cur) && cur.length >= dstRoot.length) {
      createdDirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  };

  const relPaths = trackedRes.stdout.split("\0").filter(Boolean);
  const CONCURRENCY = 32;
  let index = 0;

  const cloneOneTracked = async (rel: string): Promise<void> => {
    const segments = rel.split("/");
    if (segments.some((s) => !s || s === "." || s === ".." || s.includes("\\"))) {
      throw new Error(`Unsafe tracked path during CoW clone: ${rel}`);
    }
    const srcFile = path.join(srcRoot, ...segments);
    const dstFile = path.join(dstRoot, ...segments);
    await ensureParentDir(dstFile);
    const stat = await nonAsarFs.promises.lstat(srcFile);
    if (stat.isSymbolicLink()) {
      const linkTarget = await nonAsarFs.promises.readlink(srcFile);
      await nonAsarFs.promises.symlink(linkTarget, dstFile);
      return;
    }
    if (!stat.isFile()) {
      throw new Error(`Unexpected non-file tracked entry during CoW clone: ${rel}`);
    }
    try {
      await nonAsarFs.promises.copyFile(srcFile, dstFile, fs.constants.COPYFILE_FICLONE);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EINVAL") {
        await nonAsarFs.promises.copyFile(srcFile, dstFile);
      } else {
        throw error;
      }
    }
    if (process.platform !== "win32") {
      await nonAsarFs.promises.chmod(dstFile, stat.mode & 0o777);
    }
  };

  const workers = Array.from({ length: Math.min(CONCURRENCY, relPaths.length) }, async () => {
    while (index < relPaths.length) {
      const current = index;
      index += 1;
      await cloneOneTracked(relPaths[current]!);
    }
  });
  await Promise.all(workers);
}

export function removeGitAdminDirSafe(commonGitDir: string, adminId: string): void {
  if (!adminId || adminId.includes("/") || adminId.includes("\\") || adminId === "." || adminId === "..") {
    return;
  }
  const adminDir = path.join(commonGitDir, "worktrees", adminId);
  try {
    fs.rmSync(adminDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export function quarantineAndRemoveDir(
  dirToRemove: string,
  quarantineDir: string,
  label: string,
  renameSyncFn: (src: string, dst: string) => void,
  logger: Logger,
): void {
  if (!fs.existsSync(dirToRemove)) return;
  try {
    fs.mkdirSync(quarantineDir, { recursive: true });
    const target = path.join(quarantineDir, `${label}-${randomBytes(4).toString("hex")}`);
    renameSyncFn(dirToRemove, target);
    removeLaneTrashInBackground(target, logger);
  } catch {
    removeLaneTrashInBackground(dirToRemove, logger);
  }
}

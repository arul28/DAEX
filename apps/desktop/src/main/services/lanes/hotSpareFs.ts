import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import type { Logger } from "../logging/logger";
import { runGit } from "../git/git";
import { nonAsarFs } from "../shared/nonAsarFs";
import { retryWindowsSyncLock } from "../shared/layers/layerFileIo";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { normalizeDepRootRelPath } from "./depTreeManifest";
import type { SpareSlotMeta, SpareVerifiedInstall } from "./hotSparePool";
import { removeLaneTrashInBackground } from "./laneFolderRemoval";

/**
 * Cross-platform filesystem, atomic lock, Windows Hidden-`.git`, and CoW-clone
 * primitives for the local hot-spare worktree pool.
 */

export const HOT_SPARE_POOL_DIR_NAME = ".spare-pool";
export const STALE_CLAIM_LOCK_MS = 5 * 60 * 1000;
const LOCK_RENEW_MS = STALE_CLAIM_LOCK_MS / 5;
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

/** A lock file this worker made. */
export type HeldLock = {
  /** Whether the file on disk is still the one this worker made. False too when that can't be read. */
  isOurs(): boolean;
  /** Stop renewing, and remove the file if it is still ours. Never throws, and may be called again. */
  release(): void;
};

/** What a lock file says, which is also what tells it from any other; null when there is none to read. */
function readLockFile(lockPath: string): string | null {
  try {
    return fs.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

const HELD_FILE_WAITS_MS = [20, 40, 60, 80, 100] as const;

/**
 * Remove a file, also one that a virus scanner or indexer has open for a moment. Throws when it stays held.
 * Not with the `maxRetries` of `rmSync`: on Windows, Node 24 gives up at once on a file that is held.
 * Before every try `stillGoes` is asked, and false leaves the file: it can become another's during a wait.
 */
export function removeFileWithRetry(file: string, stillGoes: () => boolean = () => true): void {
  retryWindowsSyncLock(() => {
    if (stillGoes()) fs.rmSync(file, { force: true });
  }, { waitsMs: HELD_FILE_WAITS_MS });
}

function deleteLockFile(file: string, stillGoes?: () => boolean): void {
  try {
    removeFileWithRetry(file, stillGoes);
  } catch {
    // It gets old, and then the next worker removes it.
  }
}

/** Close the file of a lock that its worker gives up. It is old from now on, so the next worker may remove it at once. */
function closeAsOld(fd: number): void {
  try {
    fs.futimesSync(fd, 0, 0);
  } catch {
    // It is no longer renewed, so it gets old by itself.
  }
  try {
    fs.closeSync(fd);
  } catch {
    // Closed all the same.
  }
}

/**
 * Whether the open file `fd` was deleted. On Windows such a file can keep its
 * name until it is closed (`STATUS_DELETE_PENDING`). Reading it by name then
 * fails with EPERM, as for a file one has no right to, and `lstat` still finds
 * it: only its count of links, which is zero, tells the two apart. Not when the
 * file has another name too: that one still counts.
 */
function isDeleted(fd: number): boolean {
  try {
    return fs.fstatSync(fd).nlink === 0;
  } catch {
    return false;
  }
}

/** The markers (see `removeLockFile`) that this process has now. */
const markersInUse = new Set<string>();

/**
 * Whether nobody works with this marker, which says `content`, any more. Its age alone doesn't say so:
 * a worker can be paused for hours, as with the computer asleep, and then go on.
 */
function isMarkerAbandoned(marker: string, content: string): boolean {
  try {
    if (Date.now() - fs.statSync(marker).mtimeMs <= STALE_CLAIM_LOCK_MS) return false;
  } catch {
    return false;
  }
  let owner: { pid?: unknown; token?: unknown } | null = null;
  try {
    owner = JSON.parse(content);
  } catch {
    // Not one that a worker finished.
  }
  if (typeof owner?.pid !== "number") return true;
  if (owner.pid !== process.pid) return !isPidAlive(owner.pid);
  return typeof owner.token !== "string" || !markersInUse.has(owner.token);
}

/** Make the marker, or return false when there is one. Nobody sees it without its owner in it. */
function makeMarker(marker: string, token: string, stillInPlace: () => boolean = () => true): boolean {
  if (!stillInPlace()) return false;
  const owner = JSON.stringify({ pid: process.pid, token });
  const draft = `${marker}.${token}`;
  try {
    fs.writeFileSync(draft, owner, { flag: "wx" });
    try {
      if (!stillInPlace()) return false;
      fs.linkSync(draft, marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") return false;
      if (!stillInPlace()) return false;
      // A disk without hard links, such as exFAT.
      fs.writeFileSync(marker, owner, { flag: "wx" });
    }
    return true;
  } catch {
    return false;
  } finally {
    deleteLockFile(draft, stillInPlace);
  }
}

/**
 * Remove the lock file that says `content`, and never another one: between a
 * look at a lock and its removal by name, another worker could remove it too and
 * put its own there. So only the worker that makes the marker for `content` may
 * remove that lock. While it has the marker the lock stays where it is, and
 * nobody can put another in its place. A marker that a crash left is removed in
 * the same way, and the lock itself at the next try.
 */
function removeLockFile(
  lockPath: string,
  content: string,
  stillGoes: () => boolean = () => true,
  stillInPlace: () => boolean = () => true,
): boolean {
  if (!stillInPlace() || !stillGoes() || readLockFile(lockPath) !== content) return false;
  const marker = `${lockPath}.${createHash("sha256").update(content).digest("hex").slice(0, 16)}`;
  const token = randomUUID();
  markersInUse.add(token);
  try {
    if (!makeMarker(marker, token, stillInPlace)) {
      if (!stillInPlace()) return false;
      const left = readLockFile(marker);
      if (left === null) return false;
      const isAbandoned = (): boolean => stillInPlace() && isMarkerAbandoned(marker, left);
      if (isAbandoned()) removeLockFile(marker, left, isAbandoned, stillInPlace);
      return false;
    }
    try {
      const goes = (): boolean => stillInPlace() && stillGoes() && readLockFile(lockPath) === content;
      if (!goes()) return false;
      // Asked again before each try: its worker can renew the lock while a program holds the file.
      deleteLockFile(lockPath, goes);
      return stillInPlace() && !fs.existsSync(lockPath);
    } finally {
      deleteLockFile(marker, stillInPlace);
    }
  } finally {
    markersInUse.delete(token);
  }
}

/** Remove a lock file that a crash left behind. False when there is none, or someone holds it. */
export function removeStaleLockFile(lockPath: string, stillInPlace: () => boolean = () => true): boolean {
  const isStale = (): boolean => stillInPlace() && isLockFileStale(lockPath, STALE_CLAIM_LOCK_MS);
  if (!stillInPlace()) return false;
  const content = readLockFile(lockPath);
  return content !== null && isStale() && removeLockFile(lockPath, content, isStale, stillInPlace);
}

/**
 * Make the lock file, or return null when another worker has it. A lock too old
 * is taken for one a crash left and removed, so this one is kept fresh until it
 * is released, however long the work takes. Another worker can still take it
 * over, for example after the computer slept: the token in the file shows that,
 * and `onLost` hears it. The file stays open until then, so what is renewed is
 * always the file made here, never another worker's under the same name. Once
 * the lock is lost the file is closed at once, before `onLost`: on Windows a
 * deleted file can keep its name, and so every other worker out, while it is open.
 */
export function holdLockFile(
  lockPath: string,
  payload: { laneId?: string; targetWorktreePath?: string },
  platform: NodeJS.Platform = process.platform,
  onLost?: () => void,
  stillInPlace: () => boolean = () => true,
): HeldLock | null {
  if (!stillInPlace()) return null;
  const token = randomUUID();
  const content = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token, ...payload });
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // On Windows, a concurrent `open(lockPath, "wx")` against a delete-pending
    // lock name can report EBUSY/EPERM/EACCES instead of EEXIST.
    if (code === "EEXIST" || (platform === "win32" && (code === "EBUSY" || code === "EPERM" || code === "EACCES"))) {
      return null;
    }
    throw error;
  }
  try {
    fs.writeSync(fd, content);
  } catch (error) {
    // A full disk, for example.
    closeAsOld(fd);
    throw error;
  }

  /** Since when every try to read the lock was refused; null when the last one was not. */
  let refusedSince: number | null = null;
  const holder = (): "us" | "another" | "unknown" => {
    try {
      const text = fs.readFileSync(lockPath, "utf8");
      refusedSince = null;
      const held = JSON.parse(text) as { token?: unknown } | null;
      return held?.token === token ? "us" : "another";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return "another";
      if (platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        refusedSince ??= Date.now();
        // A virus scanner lets go of it again. A deleted file stays like this for as long as it is open.
        return isDeleted(fd) || Date.now() - refusedSince >= STALE_CLAIM_LOCK_MS ? "another" : "unknown";
      }
      // Not readable for a moment, or another worker is still writing it.
      refusedSince = null;
      return "unknown";
    }
  };
  /** Neither renewed nor open any more: released, or lost to another worker. */
  let ended = false;
  /** Who has the lock now. When that is another worker, gives up what is left of ours. */
  const check = (): ReturnType<typeof holder> => {
    const now = ended ? "another" : holder();
    if (ended || now !== "another") return now;
    ended = true;
    clearInterval(renewal);
    try {
      // Not `closeAsOld`: the file can be the other worker's by now.
      fs.closeSync(fd);
    } catch {
      // Closed all the same.
    }
    onLost?.();
    return now;
  };
  const renewal = setInterval(() => {
    if (check() === "another") return;
    try {
      const at = new Date();
      fs.futimesSync(fd, at, at);
    } catch {
      // The next turn tries again.
    }
  }, LOCK_RENEW_MS);
  renewal.unref?.();

  return {
    isOurs: () => check() === "us",
    release: () => {
      if (ended) return;
      ended = true;
      clearInterval(renewal);
      closeAsOld(fd);
      removeLockFile(lockPath, content, () => true, stillInPlace);
    },
  };
}

function isLockFileStale(lockPath: string, maxAgeMs: number): boolean {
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

/**
 * The lane that a manifest in the pool's `lane-manifests`, or the marker beside it, is of, or null
 * for another file. One from a spare has just the lane's name. Each later one has a part of its own too, so it never replaces
 * the one that the lane's record still names.
 */
export function laneIdOfManifest(fileName: string): string | null {
  return /^(.+?)(?:\.[0-9a-f]{8})?\.dep-manifest\.json(?:\.writing)?$/.exec(fileName)?.[1] ?? null;
}

/** Added to a manifest's name for the marker that is there until the lane's record names the manifest. */
export const MANIFEST_WRITING_SUFFIX = ".writing";

/** The tokens of the manifest markers that this process has now. */
export const manifestWritersInUse = new Set<string>();

/**
 * Whether a process is about to put `manifestPath` in its lane's record: "none" without a marker.
 * The age of a marker that names its writer doesn't say so, as a process can be paused for hours.
 * "alive" too when that can't be told.
 */
export function manifestWriter(manifestPath: string): "none" | "alive" | "gone" {
  const marker = `${manifestPath}${MANIFEST_WRITING_SUFFIX}`;
  try {
    const content = fs.readFileSync(marker, "utf8");
    let writer: { pid?: unknown; token?: unknown } | null = null;
    try {
      writer = JSON.parse(content);
    } catch {
      // A crash or a power loss cut it off.
    }
    const pid = writer?.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      return Date.now() - fs.statSync(marker).mtimeMs > STALE_CLAIM_LOCK_MS ? "gone" : "alive";
    }
    // This process still runs when it could not remove its marker, and a new one can have a crashed one's pid.
    if (pid === process.pid) {
      return typeof writer?.token === "string" && manifestWritersInUse.has(writer.token) ? "alive" : "gone";
    }
    return isPidAlive(pid) ? "alive" : "gone";
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "none" : "alive";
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
  return { ...(meta as SpareSlotMeta), verifiedInstalls: readVerifiedInstalls(meta.verifiedInstalls, meta.depRoots) };
}

/**
 * The entries of `value` that say a copy in `depRoots` is a proven install.
 * Anything else is left out: then the lane runs its install.
 */
export function readVerifiedInstalls(value: unknown, depRoots: readonly string[]): SpareVerifiedInstall[] {
  if (!Array.isArray(value)) return [];
  return (value as Array<Partial<SpareVerifiedInstall> | null>).flatMap((entry) => (
    entry?.manager === "npm" && typeof entry.ignoreScripts === "boolean" && depRoots.includes(entry.path!)
      ? [{ path: entry.path!, manager: "npm" as const, ignoreScripts: entry.ignoreScripts }]
      : []
  ));
}

export function lstatSafe(target: string): fs.Stats | undefined | "error" {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false });
  } catch {
    return "error";
  }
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
    const poolStat = fs.lstatSync(poolRoot);
    if (poolStat.isSymbolicLink() || !poolStat.isDirectory()) return false;
    return !fs.readdirSync(poolRoot, { withFileTypes: true }).some((entry) => entry.isSymbolicLink());
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

/**
 * Whether `poolRoot` already exists as a real directory at its own place under
 * `projectRoot` with no symlinked children. Unlike `isHotSparePoolInPlace`,
 * returns `false` when `poolRoot` does not exist.
 */
export function isExistingPoolInPlace(projectRoot: string, poolRoot: string): boolean {
  const st = lstatSafe(poolRoot);
  return Boolean(st && st !== "error" && st.isDirectory() && !st.isSymbolicLink() && isHotSparePoolInPlace(projectRoot, poolRoot));
}

/**
 * True when `dir` (a direct child of `poolRoot`) is a real folder at its own place under
 * `projectRoot`, or does not exist yet while its parent (`poolRoot`) is a real directory
 * at its own place. Fails closed on symlinks/junctions, non-directories, or stat errors.
 */
export function isPoolDirInPlace(projectRoot: string, dir: string): boolean {
  const st = lstatSafe(dir);
  if (st === "error") return false;
  if (st) return st.isDirectory() && !st.isSymbolicLink() && isAtOwnPlace(projectRoot, dir);
  const parent = path.dirname(dir);
  const parentStat = lstatSafe(parent);
  return Boolean(parentStat && parentStat !== "error" && parentStat.isDirectory() && !parentStat.isSymbolicLink() && isAtOwnPlace(projectRoot, parent));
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

/**
 * Whether two checkouts hold the same lockfiles but for line endings. Git for
 * Windows checks files out with CRLF by default, and npm writes a new lockfile
 * with LF, so the same lockfile can have two hashes. `relPaths` are the
 * lockfiles found in each, sorted.
 */
export function lockfilesDifferOnlyInLineEndings(
  a: { root: string; relPaths: string[] },
  b: { root: string; relPaths: string[] },
): boolean {
  if (a.relPaths.length === 0 || a.relPaths.join("\0") !== b.relPaths.join("\0")) return false;
  const content = (root: string, relPath: string): string => {
    const raw = fs.readFileSync(path.join(root, ...relPath.split("/")), "latin1");
    return relPath.endsWith(".lockb") ? raw : raw.replace(/\r\n/g, "\n");
  };
  try {
    return a.relPaths.every((relPath) => content(a.root, relPath) === content(b.root, relPath));
  } catch {
    // Gone or held since it was hashed: not known to be the same.
    return false;
  }
}

/**
 * Copies in flight at once. The copies share libuv's four threads with the
 * process's other file work: on Windows 16 or 32 copy hardly faster than 8, and
 * make that other work wait two to five times as long.
 */
const CLONE_CONCURRENCY = 8;
/** Tracked files are small and mostly cloned, not copied (never used on Windows). */
const TRACKED_CLONE_CONCURRENCY = 32;
const CLONE_RETRY_DELAYS_MS = [25, 100, 400];
/** What a disk that can't share blocks between files answers to a copy-on-write request. */
const NO_CLONE_SUPPORT_CODES: ReadonlySet<string | undefined> = new Set(["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);

/**
 * Run `work` on every item of `seed` and on every item it returns, at most
 * `concurrency` at a time. After a failure or an abort nothing new starts, and
 * the promise settles only once the running work has ended, so a caller that
 * removes the partial copy never races a late write.
 */
async function drainBounded<T>(
  seed: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<T[] | void>,
  signal?: AbortSignal,
): Promise<void> {
  const pending = [...seed];
  let running = 0;
  let failure: { error: unknown } | null = null;
  await new Promise<void>((resolve, reject) => {
    const next = (): void => {
      if (signal?.aborted) failure ??= { error: signal.reason };
      while (!failure && running < concurrency && pending.length > 0) {
        running += 1;
        void work(pending.pop()!)
          .then(
            (found) => {
              for (const item of found ?? []) pending.push(item);
            },
            (error: unknown) => {
              failure ??= { error };
            },
          )
          .then(() => {
            running -= 1;
            next();
          });
      }
      if (running > 0) return;
      if (failure) reject(failure.error);
      else resolve();
    };
    next();
  });
}

function realpathNativeAsync(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    nonAsarFs.realpath.native(target, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

/**
 * Copy one file, copy-on-write where the disk can. Never a hard link: an edit
 * in one lane's `node_modules` would reach every other lane. A file another
 * program holds for a moment (a virus scan, on Windows) is tried again.
 */
async function cloneFile(
  srcFile: string,
  dstFile: string,
  mode: number,
  assertDestSafe?: () => Promise<void>,
  requireClone = false,
): Promise<void> {
  let flags: number = requireClone ? fs.constants.COPYFILE_FICLONE_FORCE : fs.constants.COPYFILE_FICLONE;
  let retries = 0;
  for (;;) {
    if (assertDestSafe) await assertDestSafe();
    try {
      await nonAsarFs.promises.copyFile(srcFile, dstFile, flags);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (!requireClone && flags !== 0 && NO_CLONE_SUPPORT_CODES.has(code)) {
        flags = 0;
        continue;
      }
      const heldOnWindows = process.platform === "win32" && isRetryableWindowsRenameError(error);
      const delayMs = CLONE_RETRY_DELAYS_MS[retries];
      retries += 1;
      if (!(heldOnWindows || code === "EMFILE" || code === "ENFILE") || delayMs === undefined) throw error;
      // A try that got as far as the read-only mark of its source would refuse the next one.
      if (heldOnWindows) {
        if (assertDestSafe) await assertDestSafe();
        await nonAsarFs.promises.chmod(dstFile, 0o600).catch(() => {});
      }
      await defaultSleep(delayMs);
    }
  }
  if (process.platform !== "win32") {
    if (assertDestSafe) await assertDestSafe();
    await nonAsarFs.promises.chmod(dstFile, mode & 0o777);
  }
}

/**
 * Copy a link as a link, never what it leads to. Windows makes a link for a
 * file or for a folder, and Node guesses which from the target, which may not
 * be copied yet: the source link knows. A folder link with an absolute target
 * becomes a junction, the kind npm and pnpm make and the only one that needs no
 * special right. A Windows link that leads nowhere doesn't tell its kind, and
 * Node can't read it from the link: it is refused rather than guessed.
 */
async function cloneSymlink(
  srcLink: string,
  dstLink: string,
  assertDestSafe?: () => Promise<void>,
): Promise<void> {
  const target = await nonAsarFs.promises.readlink(srcLink);
  if (process.platform !== "win32") {
    if (assertDestSafe) await assertDestSafe();
    await nonAsarFs.promises.symlink(target, dstLink);
    return;
  }
  const leadsTo = await nonAsarFs.promises.stat(srcLink).catch(() => null);
  if (!leadsTo) throw new Error(`A link that leads nowhere can't be copied: ${srcLink}`);
  const canBeJunction = path.isAbsolute(target) && !target.startsWith("\\\\");
  const type = !leadsTo.isDirectory() ? "file" : canBeJunction ? "junction" : "dir";
  if (assertDestSafe) await assertDestSafe();
  await nonAsarFs.promises.symlink(target, dstLink, type);
}

/**
 * Copy a file, link or whole folder, without the names in `leaveOut` directly
 * inside it. On failure or abort the caller removes what was copied.
 */
export async function cloneEntryPreservingSymlinks(
  srcPath: string,
  dstPath: string,
  options: { signal?: AbortSignal; concurrency?: number; requireClone?: boolean; leaveOut?: ReadonlySet<string>; stillInPlace?: () => boolean } = {},
): Promise<void> {
  const { concurrency = CLONE_CONCURRENCY, stillInPlace } = options;
  // With none, nothing would be copied and the copy would still look finished.
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new RangeError(`concurrency must be a whole number above 0, not ${concurrency}`);
  }
  let anchorPath = path.dirname(dstPath);
  let expectedAnchorReal: string | undefined;
  if (stillInPlace) {
    if (!stillInPlace()) throw new Error("The hot spare pool is no longer at its own place.");
    try {
      expectedAnchorReal = fs.realpathSync.native(anchorPath);
    } catch {
      throw new Error("The hot spare pool is no longer at its own place.");
    }
  }
  const assertDestSafe: (() => Promise<void>) | undefined = expectedAnchorReal
    ? async () => {
        let live: string;
        try {
          live = await realpathNativeAsync(anchorPath);
        } catch {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
        if (!expectedAnchorReal || !pathsEqual(live, expectedAnchorReal)) {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
      }
    : undefined;
  await drainBounded(
    [{ src: srcPath, dst: dstPath }],
    concurrency,
    async ({ src, dst }) => {
      const stat = await nonAsarFs.promises.lstat(src);
      if (stat.isSymbolicLink()) {
        await cloneSymlink(src, dst, assertDestSafe);
        return;
      }
      if (stat.isDirectory()) {
        if (assertDestSafe) await assertDestSafe();
        // When guarded, refuse to follow an existing directory or symlink at `dst`.
        await nonAsarFs.promises.mkdir(dst, { recursive: !stillInPlace });
        if (src === srcPath && expectedAnchorReal) {
          anchorPath = dstPath;
          expectedAnchorReal = path.join(expectedAnchorReal, path.basename(dstPath));
          await assertDestSafe!();
        }
        const names = await nonAsarFs.promises.readdir(src);
        const kept = src === srcPath ? names.filter((name) => !options.leaveOut?.has(name)) : names;
        return kept.map((name) => ({ src: path.join(src, name), dst: path.join(dst, name) }));
      }
      if (!stat.isFile()) throw new Error(`Not a file, folder or link: ${src}`);
      await cloneFile(src, dst, stat.mode, assertDestSafe, options.requireClone);
    },
    options.signal,
  );
}

export async function cloneWorktreeTreeCow(
  srcRoot: string,
  dstRoot: string,
  _platform: NodeJS.Platform,
  stillInPlace?: () => boolean,
): Promise<void> {
  const assertInPlace = (): void => {
    if (stillInPlace && !stillInPlace()) {
      throw new Error("The hot spare pool is no longer at its own place.");
    }
  };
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

  assertInPlace();
  await nonAsarFs.promises.mkdir(dstRoot, { recursive: true });
  assertInPlace();
  let expectedDstRootReal: string | undefined;
  if (stillInPlace) {
    try {
      expectedDstRootReal = fs.realpathSync.native(dstRoot);
    } catch {
      throw new Error("The hot spare pool is no longer at its own place.");
    }
  }
  const assertDestSafe: (() => Promise<void>) | undefined = expectedDstRootReal
    ? async () => {
        let live: string;
        try {
          live = await realpathNativeAsync(dstRoot);
        } catch {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
        if (!pathsEqual(live, expectedDstRootReal!)) {
          throw new Error("The hot spare pool is no longer at its own place.");
        }
      }
    : undefined;
  const createdDirs = new Set<string>([dstRoot]);
  const ensureParentDir = async (dstFile: string): Promise<void> => {
    const parent = path.dirname(dstFile);
    if (createdDirs.has(parent)) return;
    if (assertDestSafe) await assertDestSafe();
    await nonAsarFs.promises.mkdir(parent, { recursive: true });
    let cur = parent;
    while (!createdDirs.has(cur) && cur.length >= dstRoot.length) {
      createdDirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  };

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
      await cloneSymlink(srcFile, dstFile, assertDestSafe);
      return;
    }
    if (!stat.isFile()) {
      throw new Error(`Unexpected non-file tracked entry during CoW clone: ${rel}`);
    }
    await cloneFile(srcFile, dstFile, stat.mode, assertDestSafe);
  };

  await drainBounded(trackedRes.stdout.split("\0").filter(Boolean), TRACKED_CLONE_CONCURRENCY, cloneOneTracked);
}

/**
 * Flags that change what an install prints or reads first, never what it puts
 * in `node_modules`. Each list holds only flags that tool knows. Any other
 * argument (a registry, a prefix, a workspace, a left-out group, a package)
 * makes it an install that a copied folder can't stand in for.
 */
const BENIGN_INSTALL_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["npm", new Set([
    "--prefer-offline", "--offline", "--no-audit", "--no-fund", "--no-progress",
    "--silent", "--loglevel=silent", "--loglevel=error", "--loglevel=warn",
  ])],
  ["pnpm", new Set(["--prefer-offline", "--offline", "--silent", "--loglevel=error", "--loglevel=warn"])],
  ["yarn", new Set(["--prefer-offline", "--offline", "--no-progress", "--silent"])],
  ["bun", new Set(["--prefer-offline", "--offline", "--no-progress", "--silent"])],
]);

/** The package manager that `command` starts directly; null for any other program, also a shell or corepack. */
function packageManagerOf(command: readonly string[]): string | null {
  const name = path.basename(command[0] ?? "").toLowerCase().replace(/\.(?:cmd|exe|bat)$/i, "");
  return BENIGN_INSTALL_FLAGS.has(name) ? name : null;
}

/** Whether `command` installs exactly what the lockfile says, and nothing else. */
export function classifyPureLockfileNodeInstallCommand(
  command: string[],
): { isPure: boolean; ignoreScripts: boolean; manager: string | null } {
  const impure = { isPure: false, ignoreScripts: false, manager: null };
  const manager = packageManagerOf(command);
  if (!manager) return impure;
  const benign = BENIGN_INSTALL_FLAGS.get(manager)!;
  const rawArgs = command.slice(1);
  const ignoreScripts = rawArgs.includes("--ignore-scripts");
  const args = rawArgs.filter((arg) => arg !== "--ignore-scripts" && !benign.has(arg));
  const isPure = manager === "npm"
    ? args.length === 1 && (args[0] === "ci" || args[0] === "install")
    : args.length === 2 && args[0] === "install" && args[1] === "--frozen-lockfile";
  return isPure ? { isPure, ignoreScripts, manager } : impure;
}

/**
 * Whether a command is, or may be, an install by a Node package manager, with
 * any flags and also through a shell or corepack. It says nothing about whether
 * a copy may stand in for it: `classifyPureLockfileNodeInstallCommand` does.
 */
export function mayInstallNodePackages(command: readonly string[]): boolean {
  return /(?:^|[\s"'\\/;&|(])(?:npm|npx|pnpm|pnpx|yarn|yarnpkg|bun|bunx|corepack)(?:\.(?:cmd|exe|bat))?(?=$|[\s"';&|)])/i
    .test(command.join(" "));
}

/** The `node_modules` an install in `cwd` fills, as a dependency root; null outside the worktree. */
export function installedDepRoot(cwd: string | undefined): string | null {
  const dir = (cwd ?? "").trim().replace(/\\/g, "/");
  if (path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir)) return null;
  return normalizeDepRootRelPath(path.posix.join(dir, "node_modules"));
}

/** Whether `dir` declares workspaces: an install there, or in one of them, can fill folders of all of them. */
function declaresWorkspaces(dir: string): boolean {
  if (["pnpm-workspace.yaml", "pnpm-workspace.yml"].some((name) => fs.existsSync(path.join(dir, name)))) return true;
  const file = path.join(dir, "package.json");
  if (!fs.existsSync(file)) return false;
  const manifest = readJsonFileSafe<unknown>(file);
  return !isJsonObject(manifest) || manifest.workspaces !== undefined;
}

/**
 * Whether npm may take `dir` for one of the workspaces that the package.json in
 * `root`, a folder above it, declares. npm then installs in `root` instead. Only
 * plain paths that lead elsewhere show that it doesn't: what a pattern matches
 * is not worked out here.
 */
function mayBeNpmWorkspaceOf(root: string, dir: string, verified: boolean): boolean {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) return false;
  const manifest = readJsonFileSafe<unknown>(file);
  if (!isJsonObject(manifest)) return true;
  if (manifest.workspaces === undefined) return false;
  const patterns = isJsonObject(manifest.workspaces) ? manifest.workspaces.packages : manifest.workspaces;
  return !Array.isArray(patterns) || patterns.some((pattern) => {
    // A separately verified install outside a simple workspace glob.
    if (verified && typeof pattern === "string" && /^[\w@.+/-]+\/\*$/.test(pattern) && !pattern.split("/").includes("..")) {
      const parent = safeRealpathSync(path.join(root, pattern.slice(0, -2)));
      return pathsEqual(parent, dir) || isPathInside(dir, parent);
    }
    if (typeof pattern !== "string" || !/^[\w@.+/-]+$/.test(pattern) || pattern.split("/").includes("..")) return true;
    // npm reads `/web` and `./web/` as `web`. By its real path, another spelling or a link is the same folder.
    const workspace = safeRealpathSync(path.join(root, pattern));
    return pathsEqual(workspace, dir) || isPathInside(dir, workspace);
  });
}

/**
 * `dir` and the folders above it, up to `worktreePath`. By their real paths:
 * one of the two may come through a link, as below macOS's `/var`.
 */
function foldersUpTo(dir: string, worktreePath: string): string[] {
  const last = safeRealpathSync(worktreePath);
  const folders = [safeRealpathSync(dir)];
  for (;;) {
    const folder = folders.at(-1)!;
    if (pathsEqual(folder, last) || path.dirname(folder) === folder) return folders;
    folders.push(path.dirname(folder));
  }
}

/**
 * Whether an install run in `dir` may also fill another `node_modules` than the
 * one there: through any argument not known to leave the place alone, a shell,
 * workspaces, or because npm goes up to a folder that has a package.json.
 */
export function installMayFillOtherFolders(command: readonly string[], dir: string, worktreePath: string): boolean {
  const manager = packageManagerOf(command);
  if (!manager) return true;
  const staysHere = (arg: string): boolean =>
    ["ci", "install", "--ignore-scripts", "--frozen-lockfile"].includes(arg) || BENIGN_INSTALL_FLAGS.get(manager)!.has(arg);
  return !command.slice(1).every(staysHere)
    || !fs.existsSync(path.join(dir, "package.json"))
    || foldersUpTo(dir, worktreePath).some(declaresWorkspaces);
}

/** Every script of a project's own that npm runs on an install, and those pnpm, Yarn and Bun run. */
const INSTALL_LIFECYCLE_SCRIPT_KEYS = [
  "preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare",
  "predependencies", "dependencies", "postdependencies",
] as const;

function packageHasInstallLifecycleScripts(pkgDir: string): boolean {
  // Without an install script of its own, npm builds a package that has this file.
  if (fs.existsSync(path.join(pkgDir, "binding.gyp"))) return true;
  let parsed: { scripts?: Record<string, unknown> } | null;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> } | null;
  } catch {
    // Fail closed: if package.json is missing or unreadable, keep install running.
    return true;
  }
  const scripts = parsed?.scripts;
  if (scripts && typeof scripts === "object") {
    for (const key of INSTALL_LIFECYCLE_SCRIPT_KEYS) {
      const val = scripts[key];
      if (typeof val === "string" && val.trim().length > 0) return true;
    }
  }
  return false;
}

/**
 * True if `pkgDir/package.json` (or any workspace package it declares) has
 * scripts an install runs, or a native addon it builds, that may generate files
 * outside `node_modules`. Fails closed on unreadable JSON, linked workspace
 * folders, or complex workspace globs so required install-script outputs are
 * never skipped.
 */
export function hasInstallLifecycleScripts(pkgDir: string): boolean {
  if (packageHasInstallLifecycleScripts(pkgDir)) return true;

  // pnpm workspaces are declared in pnpm-workspace.yaml rather than
  // package.json; fail closed so workspace postinstall scripts still run.
  if (
    fs.existsSync(path.join(pkgDir, "pnpm-workspace.yaml")) ||
    fs.existsSync(path.join(pkgDir, "pnpm-workspace.yml"))
  ) {
    return true;
  }

  let parsed: { workspaces?: unknown };
  try {
    parsed = (JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) ?? {}) as { workspaces?: unknown };
  } catch {
    return true;
  }
  const rawWorkspaces = Array.isArray(parsed.workspaces)
    ? parsed.workspaces
    : parsed.workspaces &&
        typeof parsed.workspaces === "object" &&
        Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
      ? (parsed.workspaces as { packages: unknown[] }).packages
      : null;
  if (!rawWorkspaces || rawWorkspaces.length === 0) return false;

  for (const pattern of rawWorkspaces) {
    if (typeof pattern !== "string") return true;
    const trimmed = pattern.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!trimmed || trimmed.startsWith("!")) continue;
    if (/\*\*|[?[\]{}()]/.test(trimmed) || trimmed.split("/").includes("..")) return true;
    if (path.posix.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) return true;
    if (trimmed.endsWith("/*")) {
      const parentRel = trimmed.slice(0, -2);
      if (parentRel.includes("*")) return true;
      const parentDir = path.join(pkgDir, ...parentRel.split("/"));
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(parentDir, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const entry of entries) {
        // npm follows it, to a package this doesn't read.
        if (entry.isSymbolicLink()) return true;
        if (!entry.isDirectory()) continue;
        const wsDir = path.join(parentDir, entry.name);
        if (fs.existsSync(path.join(wsDir, "package.json")) && packageHasInstallLifecycleScripts(wsDir)) return true;
      }
    } else if (trimmed.includes("*")) {
      return true;
    } else {
      const wsDir = path.join(pkgDir, ...trimmed.split("/"));
      if (fs.existsSync(path.join(wsDir, "package.json")) && packageHasInstallLifecycleScripts(wsDir)) return true;
    }
  }
  return false;
}

/** Settings that change which packages npm installs, how it lays them out, whether it stops, or which other settings it reads. */
const NPM_TREE_SETTINGS: ReadonlySet<string> = new Set([
  "omit", "include", "only", "also", "production", "dev", "optional", "peer", "os", "cpu", "libc",
  "prefix", "global", "location", "userconfig", "globalconfig", "engine-strict", "global-style", "legacy-bundling", "install-strategy", "install-links", "bin-links", "ignore-scripts",
  "legacy-peer-deps", "strict-peer-deps", "force", "dry-run", "package-lock", "package-lock-only", "shrinkwrap", "node-linker",
  "workspace", "workspaces", "include-workspace-root",
]);

/** Whether `env` makes `npm ci` install something else than the lockfile alone says. */
export function envChangesNpmInstall(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([key, value]) => {
    if (!value) return false;
    // As npm reads it: any case, and `_` for `-`.
    const name = key.toLowerCase();
    if (name === "node_env") return value === "production";
    return name.startsWith("npm_config_") && NPM_TREE_SETTINGS.has(name.slice("npm_config_".length).replace(/_/g, "-"));
  });
}

/** Whether an `.npmrc` has a setting that changes what npm installs, whatever its value. One that can't be read may. */
function npmrcChangesNpmInstall(file: string, verifiedProject = false): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
  return text.split(/[\r\n]+/).some((line) => {
    if (/^\s*(?:[;#]|$)/.test(line)) return false;
    const name = line.split("=")[0]!.replace(/["'\s]|\[\]/g, "").toLowerCase().replace(/_/g, "-");
    // Only the project's own, byte-verified .npmrc can opt into this.
    if (verifiedProject && /^\s*legacy-peer-deps\s*=\s*true\s*$/i.test(line)) return false;
    return name.includes("${") || NPM_TREE_SETTINGS.has(name);
  });
}

/**
 * Whether npm's settings make an install in `dir` give something else than the
 * lockfile alone says: `env`, a settings file, or workspaces that `dir` may be
 * one of. The files are the person's own, the computer's, and those in `dir` and
 * above it, up to `worktreePath`. A setting that sends npm to yet another file
 * counts as a change, so no other file has to be found.
 */
export function npmSettingsChangeInstall(dir: string, worktreePath: string, env: NodeJS.ProcessEnv, verified = false): boolean {
  if (envChangesNpmInstall(env)) return true;
  // Windows has `Path`, and a copy of its environment no longer finds that as `PATH`.
  const fromEnv = (name: string): string | undefined =>
    Object.entries(env).find(([key, value]) => value && key.toLowerCase() === name)?.[1];
  const home = fromEnv("home") ?? os.homedir();
  // npm would look for it from the folder it runs in.
  if (!path.isAbsolute(home)) return true;
  const [folder, ...above] = foldersUpTo(dir, worktreePath);
  if (above.some((root) => mayBeNpmWorkspaceOf(root, folder!, verified))) return true;
  return npmrcChangesNpmInstall(path.join(folder!, ".npmrc"), verified)
    || [path.join(home, ".npmrc"), ...npmGlobalConfigFiles(fromEnv), ...above.map((at) => path.join(at, ".npmrc"))]
      .some((file) => npmrcChangesNpmInstall(file));
}

/** Where npm's settings for the whole computer can be: `etc/npmrc` beside the Node.js that a command finds. */
function npmGlobalConfigFiles(fromEnv: (name: string) => string | undefined): string[] {
  const isWin = process.platform === "win32";
  const prefixes = new Set<string>();
  const prefix = fromEnv("prefix");
  if (prefix) prefixes.add(prefix);
  // The installer for Windows comes with this one.
  const appData = isWin ? fromEnv("appdata") : undefined;
  if (appData) prefixes.add(path.join(appData, "npm"));
  for (const entry of (fromEnv("path") ?? "").split(path.delimiter)) {
    const node = path.join(entry, isWin ? "node.exe" : "node");
    if (!entry || !fs.existsSync(node)) continue;
    // A version manager or Homebrew puts a link there.
    for (const bin of [entry, path.dirname(safeRealpathSync(node))]) prefixes.add(isWin ? bin : path.dirname(bin));
  }
  return [...prefixes].map((dir) => path.join(dir, "etc", "npmrc"));
}

type NpmLockPackage = {
  version?: unknown;
  resolved?: unknown;
  integrity?: unknown;
  link?: unknown;
  optional?: unknown;
  optionalDependencies?: unknown;
  hasInstallScript?: unknown;
  bin?: unknown;
  os?: unknown;
  cpu?: unknown;
  libc?: unknown;
};

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The packages a lockfile of npm 7 or later names, by folder; null for any other file. */
function readNpmLockPackages(lockPath: string): Record<string, NpmLockPackage> | null {
  const packages = readJsonFileSafe<{ packages?: unknown }>(lockPath)?.packages;
  return isJsonObject(packages) && Object.values(packages).every(isJsonObject)
    ? packages as Record<string, NpmLockPackage>
    : null;
}

/** The lockfile npm reads in `dir`: a shrinkwrap wins. */
function npmLockfilePath(dir: string): string {
  const shrinkwrap = path.join(dir, "npm-shrinkwrap.json");
  return fs.existsSync(shrinkwrap) ? shrinkwrap : path.join(dir, "package-lock.json");
}

const npmInstallRecordPath = (dir: string): string => path.join(dir, "node_modules", ".package-lock.json");

/** Caches tools keep in `node_modules`. npm never makes them, and they can be larger than the packages. */
export const NODE_MODULES_CACHE_NAMES: ReadonlySet<string> = new Set([".cache", ".vite", ".vite-temp", ".vitest"]);

/** Whether `value` meets a package's `os`, `cpu` or `libc` list, read as npm reads it. */
function fitsPlatformList(list: unknown, value: string): boolean {
  const names = typeof list === "string" ? [list] : list;
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) return true;
  if (names.length === 1 && names[0] === "any") return true;
  const refused = names.filter((name) => name.startsWith("!"));
  if (refused.includes(`!${value}`)) return false;
  return refused.length === names.length || names.includes(value);
}

let hostLibcKnown: "glibc" | "musl" | null | undefined;

/** The C library of this Linux; null when it can't be told. */
function hostLibc(): "glibc" | "musl" | null {
  if (hostLibcKnown !== undefined) return hostLibcKnown;
  hostLibcKnown = null;
  try {
    const ldd = fs.readFileSync("/usr/bin/ldd", "utf8");
    hostLibcKnown = ldd.includes("musl") ? "musl" : ldd.includes("GNU C Library") ? "glibc" : null;
  } catch {
    // Not there on every Linux.
  }
  return hostLibcKnown;
}

/** Whether a package says it is not for this computer, so npm leaves it out if it is optional. */
function isForAnotherPlatform(pkg: NpmLockPackage): boolean {
  if (!fitsPlatformList(pkg.os, process.platform) || !fitsPlatformList(pkg.cpu, process.arch)) return true;
  if (pkg.libc === undefined) return false;
  if (process.platform !== "linux") return true;
  const libc = hostLibc();
  return libc !== null && !fitsPlatformList(pkg.libc, libc);
}

/**
 * Whether an install may have built or made something in an installed package. A
 * lockfile only says that a package has install scripts, and npm doesn't record
 * whether they ran, so a checkout installed with `--ignore-scripts` looks the
 * same as one with its native addons built.
 */
function needsItsInstallScript(pkgDir: string, pkg: NpmLockPackage): boolean {
  // `npm ci` builds any package with this file, also when the lockfile names no
  // script for it, and also when its package.json says `"gypfile": false`.
  if (fs.existsSync(path.join(pkgDir, "binding.gyp"))) return true;
  if (!pkg.hasInstallScript) return false;
  const manifest = readJsonFileSafe<{ scripts?: Record<string, unknown> }>(path.join(pkgDir, "package.json"));
  if (!manifest) return true;
  // The mark can be left from how it was published: fsevents ships its addon and has nothing to run.
  if (!["preinstall", "install", "postinstall"].some((key) => manifest.scripts?.[key])) return false;
  const name = /^https:\/\/registry\.npmjs\.org\/([^/]+)\/-\//.exec(String(pkg.resolved))?.[1];
  // core-js prints a message. esbuild puts the program from its platform package
  // in the place of a launcher that starts that same program.
  if (name === "core-js") return false;
  const platformPackage = `@esbuild/${process.platform}-${process.arch}`;
  return !(name === "esbuild" && isJsonObject(pkg.optionalDependencies) && platformPackage in pkg.optionalDependencies);
}

/** What makes two package.json files ask npm for the same packages. */
const NPM_MANIFEST_FIELDS = [
  "dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta",
  "workspaces", "bundleDependencies", "bundledDependencies",
] as const;

/** The packages npm installed in `dir`, by folder, when they are what the lockfile asks for here; or null. */
function checkNpmInstall(dir: string, ignoreScripts: boolean, verifiedWorkspaces?: string[], installedDir = dir, omitted?: ReadonlySet<string>): Record<string, NpmLockPackage> | null {
  const wanted = readNpmLockPackages(npmLockfilePath(dir));
  const installed = readNpmLockPackages(npmInstallRecordPath(installedDir));
  const manifest = readJsonFileSafe<unknown>(path.join(dir, "package.json"));
  const root = wanted?.[""] as Record<string, unknown> | undefined;
  if (!wanted || !installed || !root || !isJsonObject(manifest)) return null;

  // A package.json that asks for more than the lockfile has: npm would stop or add it.
  const asked = (from: Record<string, unknown>, field: string): string => {
    const value = from[field];
    return JSON.stringify(isJsonObject(value) ? Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)) : value ?? []);
  };
  if (NPM_MANIFEST_FIELDS.some((field) => asked(manifest, field) !== asked(root, field))) return null;
  // Only snapshot inventories also bind the exact manifest (including overrides).
  if (manifest.overrides !== undefined && !verifiedWorkspaces) return null;

  /** npm leaves out an optional package for another platform, and with it what is nested inside. */
  const members = new Set(verifiedWorkspaces);
  const isLeftOutHere = (folder: string): boolean => {
    const want = wanted[folder];
    if (!want?.optional || installed[folder]) return false;
    if (verifiedWorkspaces && omitted?.has(folder)) return true;
    const nestedAt = folder.lastIndexOf("/node_modules/");
    return isForAnotherPlatform(want) || (nestedAt > 0 && isLeftOutHere(folder.slice(0, nestedAt)));
  };
  for (const [folder, want] of Object.entries(wanted)) {
    if (folder === "") continue;
    // Only Cloud snapshots have a separately authenticated inventory of
    // workspace manifests, links and nested packages. Spares still refuse them.
    if (want.link) {
      if (typeof want.resolved !== "string" || !members.has(want.resolved)
        || installed[folder]?.resolved !== want.resolved || !installed[folder]?.link) return null;
      continue;
    }
    if (!folder.startsWith("node_modules/")) {
      if (members.has(folder) && installed[folder]) continue;
      if (!folder.includes("/node_modules/") || !members.has(folder.split("/node_modules/")[0]!)) return null;
    }
    if (typeof want.resolved === "string" && want.resolved.startsWith("file:") && !want.integrity) return null;
    const have = installed[folder];
    if (!have) {
      if (!isLeftOutHere(folder)) return null;
      continue;
    }
    if (have.version !== want.version || have.resolved !== want.resolved || have.integrity !== want.integrity) return null;
    // Installed for another computer, as with `--os` or `--cpu`.
    if (isForAnotherPlatform(want)) return null;
    if (!ignoreScripts && needsItsInstallScript(path.join(installedDir, ...folder.split("/")), have)) return null;
  }
  return Object.keys(installed).every((folder) => Object.hasOwn(wanted, folder)) ? installed : null;
}

/**
 * Whether `dir/node_modules` holds what the npm lockfile in `dir` asks for on
 * this computer, by the record npm keeps of its last install
 * (`node_modules/.package-lock.json`). Matching lockfiles alone don't show that:
 * after a pull the lockfile is new and the packages are not. Unless the install
 * is one with `ignoreScripts`, no package may need its install script.
 */
export function npmInstallMatchesLockfile(dir: string, options: { ignoreScripts: boolean; verifiedWorkspaces?: string[]; installedDir?: string; omitted?: ReadonlySet<string> }): boolean {
  return checkNpmInstall(dir, options.ignoreScripts, options.verifiedWorkspaces, options.installedDir, options.omitted) !== null;
}

/**
 * When npm finished the install in `dir`, or null when `node_modules` is not
 * exactly that install, so a copy could not stand in for `npm ci`. npm writes
 * its record last: a newer package file was edited, rebuilt or is being
 * replaced. The same answer before and after a copy means nothing changed under it.
 */
export async function npmInstallTime(dir: string, options: { ignoreScripts: boolean }): Promise<number | null> {
  const installed = checkNpmInstall(dir, options.ignoreScripts);
  if (!installed) return null;
  const { lstat, readdir } = nonAsarFs.promises;
  /** What a folder holds: packages or scopes of them, the commands of packages, or a package's own files. */
  type Walk = { folder: string; holds: "packages" | "commands" | "files" };
  try {
    const installedAt = (await lstat(npmInstallRecordPath(dir))).mtimeMs;
    const present = new Set<string>();
    await drainBounded<Walk>([{ folder: "node_modules", holds: "packages" }], CLONE_CONCURRENCY, async ({ folder, holds }) => {
      const found: Walk[] = [];
      const isScope = path.posix.basename(folder).startsWith("@");
      for (const name of await readdir(path.join(dir, folder))) {
        const child = `${folder}/${name}`;
        let childHolds: Walk["holds"] = "files";
        if (holds === "packages") {
          if (folder === "node_modules" && (name === ".package-lock.json" || NODE_MODULES_CACHE_NAMES.has(name))) continue;
          if (!isScope && name === ".bin") childHolds = "commands";
          else if (!isScope && name.startsWith("@")) childHolds = "packages";
          // `npm ci` would delete it: a package added by hand, or one like `.prisma`,
          // made from this checkout's own files, which a lane has at another commit.
          else if (!Object.hasOwn(installed, child)) throw new Error(`Not from the lockfile: ${child}`);
        } else if (name === "node_modules" && Object.hasOwn(installed, folder)) {
          childHolds = "packages";
        }
        const stat = await lstat(path.join(dir, child));
        // Folders that only hold packages change when a tool adds its cache.
        if (childHolds !== "packages" && stat.mtimeMs > installedAt) throw new Error(`Newer than the install: ${child}`);
        if (holds === "commands" || stat.isDirectory()) present.add(child);
        else if (holds === "packages") throw new Error(`Not a folder: ${child}`);
        if (stat.isDirectory()) found.push({ folder: child, holds: childHolds });
      }
      return found;
    });
    // On Windows npm makes one for each shell: sh, cmd and PowerShell.
    const commandFiles = process.platform === "win32" ? ["", ".cmd", ".ps1"] : [""];
    const isComplete = Object.entries(installed).every(([folder, pkg]) => {
      // Without its commands it was installed with `--no-bin-links`.
      const commands = `${folder.slice(0, folder.lastIndexOf("node_modules/"))}node_modules/.bin`;
      return present.has(folder)
        && Object.keys(isJsonObject(pkg.bin) ? pkg.bin : {})
          .every((name) => commandFiles.every((end) => present.has(`${commands}/${name}${end}`)));
    });
    return isComplete ? installedAt : null;
  } catch {
    return null;
  }
}

export function removeGitAdminDirSafe(commonGitDir: string, adminId: string): void {
  if (!adminId || adminId.includes("/") || adminId.includes("\\") || adminId === "." || adminId === "..") {
    return;
  }
  const adminDir = path.join(commonGitDir, "worktrees", adminId);
  if (!isAtOwnPlace(commonGitDir, adminDir)) {
    return;
  }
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
  guards?: { isSourceInPlace?: () => boolean; isQuarantineInPlace?: () => boolean; noInPlaceFallback?: boolean },
): boolean {
  let sourceRealPath: string;
  try {
    const st = fs.lstatSync(dirToRemove, { throwIfNoEntry: false });
    if (!st) return true;
    if (st.isSymbolicLink()) {
      // Unlink only the link itself (never its target) when called without an explicit source guard
      // (e.g. rollback of a claimed path so a stale link never blocks fallback `git worktree add`).
      if (!guards?.isSourceInPlace) {
        try {
          fs.unlinkSync(dirToRemove);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
    if (guards?.isSourceInPlace && !guards.isSourceInPlace()) return false;
    sourceRealPath = fs.realpathSync.native(dirToRemove);
  } catch {
    return false;
  }
  try {
    if (guards?.isQuarantineInPlace && !guards.isQuarantineInPlace()) return false;
    fs.mkdirSync(quarantineDir, { recursive: true });
    if (guards?.isQuarantineInPlace && !guards.isQuarantineInPlace()) return false;
    const quarantineRealPath = fs.realpathSync.native(quarantineDir);
    const targetName = `${label}-${randomBytes(4).toString("hex")}`;
    const target = path.join(quarantineDir, targetName);
    const expectedTargetRealPath = path.join(quarantineRealPath, targetName);
    renameSyncFn(dirToRemove, target);
    if (guards?.isQuarantineInPlace && !guards.isQuarantineInPlace()) return true;
    removeLaneTrashInBackground(target, logger, { expectedRealPath: expectedTargetRealPath });
    return true;
  } catch {
    if (guards?.noInPlaceFallback) return false;
    if (guards?.isSourceInPlace && !guards.isSourceInPlace()) return false;
    try {
      const st = fs.lstatSync(dirToRemove, { throwIfNoEntry: false });
      if (!st) return true;
      if (st.isSymbolicLink() || fs.realpathSync.native(dirToRemove) !== sourceRealPath) return false;
    } catch {
      return false;
    }
    removeLaneTrashInBackground(dirToRemove, logger, { expectedRealPath: sourceRealPath });
    return true;
  }
}

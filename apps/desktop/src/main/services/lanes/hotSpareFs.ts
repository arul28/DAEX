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
  if (a.relPaths.join("\0") !== b.relPaths.join("\0")) return false;
  const content = (root: string, relPath: string): string => {
    const raw = fs.readFileSync(path.join(root, ...relPath.split("/")), "latin1");
    return relPath.endsWith(".lockb") ? raw : raw.replace(/\r\n/g, "\n");
  };
  return a.relPaths.every((relPath) => content(a.root, relPath) === content(b.root, relPath));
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

/**
 * Copy one file, copy-on-write where the disk can. Never a hard link: an edit
 * in one lane's `node_modules` would reach every other lane. A file another
 * program holds for a moment (a virus scan, on Windows) is tried again.
 */
async function cloneFile(srcFile: string, dstFile: string, mode: number): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await nonAsarFs.promises.copyFile(srcFile, dstFile, fs.constants.COPYFILE_FICLONE);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EINVAL") {
        await nonAsarFs.promises.copyFile(srcFile, dstFile);
        break;
      }
      const passing = code === "EMFILE" || code === "ENFILE"
        || (process.platform === "win32" && isRetryableWindowsRenameError(error));
      const delayMs = CLONE_RETRY_DELAYS_MS[attempt];
      if (!passing || delayMs === undefined) throw error;
      await defaultSleep(delayMs);
    }
  }
  if (process.platform !== "win32") {
    await nonAsarFs.promises.chmod(dstFile, mode & 0o777);
  }
}

/**
 * Copy a link as a link, never what it leads to. Windows makes a link for a
 * file or for a folder, and Node guesses which from the target, which may not
 * be copied yet: the source link knows. A folder link with an absolute target
 * becomes a junction, the kind npm and pnpm make and the only one that needs no
 * special right.
 */
async function cloneSymlink(srcLink: string, dstLink: string): Promise<void> {
  const target = await nonAsarFs.promises.readlink(srcLink);
  if (process.platform !== "win32") {
    await nonAsarFs.promises.symlink(target, dstLink);
    return;
  }
  const leadsTo = await nonAsarFs.promises.stat(srcLink).catch(() => null);
  const canBeJunction = path.isAbsolute(target) && !target.startsWith("\\\\");
  const type = canBeJunction && (!leadsTo || leadsTo.isDirectory())
    ? "junction"
    : leadsTo?.isDirectory() ? "dir" : "file";
  await nonAsarFs.promises.symlink(target, dstLink, type);
}

/**
 * Copy a file, link or whole folder, without the names in `leaveOut` directly
 * inside it. On failure or abort the caller removes what was copied.
 */
export async function cloneEntryPreservingSymlinks(
  srcPath: string,
  dstPath: string,
  options: { signal?: AbortSignal; concurrency?: number; leaveOut?: ReadonlySet<string> } = {},
): Promise<void> {
  await drainBounded(
    [{ src: srcPath, dst: dstPath }],
    options.concurrency ?? CLONE_CONCURRENCY,
    async ({ src, dst }) => {
      const stat = await nonAsarFs.promises.lstat(src);
      if (stat.isSymbolicLink()) {
        await cloneSymlink(src, dst);
        return;
      }
      if (stat.isDirectory()) {
        await nonAsarFs.promises.mkdir(dst, { recursive: true });
        const names = await nonAsarFs.promises.readdir(src);
        const kept = src === srcPath ? names.filter((name) => !options.leaveOut?.has(name)) : names;
        return kept.map((name) => ({ src: path.join(src, name), dst: path.join(dst, name) }));
      }
      if (!stat.isFile()) throw new Error(`Not a file, folder or link: ${src}`);
      await cloneFile(src, dst, stat.mode);
    },
    options.signal,
  );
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
      await cloneSymlink(srcFile, dstFile);
      return;
    }
    if (!stat.isFile()) {
      throw new Error(`Unexpected non-file tracked entry during CoW clone: ${rel}`);
    }
    await cloneFile(srcFile, dstFile, stat.mode);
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

/** Whether `command` installs exactly what the lockfile says, and nothing else. */
export function classifyPureLockfileNodeInstallCommand(
  command: string[],
): { isPure: boolean; ignoreScripts: boolean; manager: string | null } {
  const impure = { isPure: false, ignoreScripts: false, manager: null };
  if (command.length === 0) return impure;
  const manager = path.basename(command[0]!).toLowerCase().replace(/\.(?:cmd|exe|bat)$/i, "");
  const benign = BENIGN_INSTALL_FLAGS.get(manager);
  if (!benign) return impure;
  const rawArgs = command.slice(1);
  const ignoreScripts = rawArgs.includes("--ignore-scripts");
  const args = rawArgs.filter((arg) => arg !== "--ignore-scripts" && !benign.has(arg));
  const isPure = manager === "npm"
    ? args.length === 1 && (args[0] === "ci" || args[0] === "install")
    : args.length === 2 && args[0] === "install" && args[1] === "--frozen-lockfile";
  return isPure ? { isPure, ignoreScripts, manager } : impure;
}

/** The `node_modules` an install in `cwd` fills, as a dependency root; null outside the worktree. */
export function installedDepRoot(cwd: string | undefined): string | null {
  const dir = (cwd ?? "").trim().replace(/\\/g, "/");
  if (path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir)) return null;
  return normalizeDepRootRelPath(path.posix.join(dir, "node_modules"));
}

const INSTALL_LIFECYCLE_SCRIPT_KEYS = ["preinstall", "install", "postinstall", "prepare"] as const;

function packageJsonHasInstallLifecycleScripts(pkgJsonPath: string): boolean {
  let parsed: { scripts?: Record<string, unknown>; workspaces?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      scripts?: Record<string, unknown>;
      workspaces?: unknown;
    };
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
 * `preinstall` / `install` / `postinstall` / `prepare` lifecycle scripts that
 * may generate files outside `node_modules`. Fails closed on unreadable JSON
 * or complex workspace globs so required install-script outputs are never skipped.
 */
export function hasInstallLifecycleScripts(pkgDir: string): boolean {
  const rootPkgPath = path.join(pkgDir, "package.json");
  if (packageJsonHasInstallLifecycleScripts(rootPkgPath)) return true;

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
    parsed = JSON.parse(fs.readFileSync(rootPkgPath, "utf8")) as { workspaces?: unknown };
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
    if (trimmed.includes("**") || trimmed.includes("?") || trimmed.includes("[")) {
      return true;
    }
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
        if (!entry.isDirectory()) continue;
        const wsPkg = path.join(parentDir, entry.name, "package.json");
        if (fs.existsSync(wsPkg) && packageJsonHasInstallLifecycleScripts(wsPkg)) return true;
      }
    } else if (trimmed.includes("*")) {
      return true;
    } else {
      const wsPkg = path.join(pkgDir, ...trimmed.split("/"), "package.json");
      if (fs.existsSync(wsPkg) && packageJsonHasInstallLifecycleScripts(wsPkg)) return true;
    }
  }
  return false;
}

type NpmLockPackage = {
  version?: unknown;
  resolved?: unknown;
  integrity?: unknown;
  link?: unknown;
  optional?: unknown;
};

/** The packages a lockfile of npm 7 or later names, by folder; null for any other file. */
function readNpmLockPackages(lockPath: string): Record<string, NpmLockPackage> | null {
  const packages = readJsonFileSafe<{ packages?: unknown }>(lockPath)?.packages;
  return packages && typeof packages === "object" && !Array.isArray(packages)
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

type NpmInstallCheck = { installed: string[]; leftOutOptional: boolean };

function checkNpmInstall(dir: string): NpmInstallCheck | null {
  const wanted = readNpmLockPackages(npmLockfilePath(dir));
  const installed = readNpmLockPackages(npmInstallRecordPath(dir));
  const manifest = readJsonFileSafe<Record<string, unknown>>(path.join(dir, "package.json"));
  if (!wanted || !installed || !manifest) return null;

  // A package.json that asks for more than the lockfile has: npm would stop or add it.
  const asked = (from: unknown, field: string): string =>
    JSON.stringify(Object.entries((from as Record<string, object> | undefined)?.[field] ?? {}).sort());
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (asked(manifest, field) !== asked(wanted[""], field)) return null;
  }

  let leftOutOptional = false;
  for (const [folder, want] of Object.entries(wanted)) {
    if (folder === "") continue;
    // A workspace or a linked or local folder: its content is not in the lockfile.
    if (!folder.startsWith("node_modules/") || want.link) return null;
    if (typeof want.resolved === "string" && want.resolved.startsWith("file:") && !want.integrity) return null;
    const have = installed[folder];
    if (!have) {
      if (!want.optional) return null;
      leftOutOptional = true;
      continue;
    }
    if (have.version !== want.version || have.resolved !== want.resolved || have.integrity !== want.integrity) return null;
  }
  const folders = Object.keys(installed);
  return folders.every((folder) => folder in wanted) ? { installed: folders, leftOutOptional } : null;
}

/**
 * Whether `dir/node_modules` holds what the npm lockfile in `dir` asks for, by
 * the record npm keeps of its last install (`node_modules/.package-lock.json`).
 * Matching lockfiles alone don't show that: after a pull the lockfile is new and
 * the packages are not.
 */
export function npmInstallMatchesLockfile(dir: string): boolean {
  return checkNpmInstall(dir) !== null;
}

/**
 * When npm finished the install in `dir`, or null when `node_modules` is not
 * exactly that install, so a copy could not stand in for `npm ci`. npm writes
 * its record last: a newer package file was edited, rebuilt or is being
 * replaced. The same answer before and after a copy means nothing changed under it.
 */
export async function npmInstallTime(dir: string): Promise<number | null> {
  const check = checkNpmInstall(dir);
  if (!check) return null;
  const { lstat, readdir } = nonAsarFs.promises;
  try {
    const installedAt = (await lstat(npmInstallRecordPath(dir))).mtimeMs;
    // npm leaves out optional packages made for other systems. Only a run that
    // has read this lockfile shows that a missing one is not simply new.
    if (check.leftOutOptional && (await lstat(npmLockfilePath(dir))).mtimeMs > installedAt) return null;

    const present = new Set<string>();
    await drainBounded([{ folder: "node_modules", holdsPackages: true }], CLONE_CONCURRENCY, async ({ folder, holdsPackages }) => {
      const found: Array<{ folder: string; holdsPackages: boolean }> = [];
      for (const name of await readdir(path.join(dir, folder))) {
        if (holdsPackages && name.startsWith(".")) {
          if (name === ".bin" || name === ".package-lock.json" || NODE_MODULES_CACHE_NAMES.has(name)) continue;
          // Such as `.prisma`: made from this checkout's own files, which a lane has at another commit.
          throw new Error(`Not from the lockfile: ${folder}/${name}`);
        }
        const child = `${folder}/${name}`;
        const stat = await lstat(path.join(dir, child));
        // Folders that only hold packages change when a tool adds its cache.
        const childHoldsPackages = name === "node_modules" || (holdsPackages && name.startsWith("@"));
        if (!childHoldsPackages && stat.mtimeMs > installedAt) throw new Error(`Newer than the install: ${child}`);
        if (!stat.isDirectory()) continue;
        present.add(child);
        found.push({ folder: child, holdsPackages: childHoldsPackages });
      }
      return found;
    });
    return check.installed.every((folder) => present.has(folder)) ? installedAt : null;
  } catch {
    return null;
  }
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

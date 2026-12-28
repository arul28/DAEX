import fs from "node:fs";
import path from "node:path";
import { hasTable, openReadOnlyDatabase } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { pathKey, pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { resolveMachineAdeDir } from "./machineLayout";
import { worktreeParentFromPath } from "../../../../desktop/src/shared/linkedWorktree";
import { ADE_DIR_NAMES, hasAdeDirIn, isAdeDirName, onForgetResolvedAdeDirs, resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";

export type ProjectRootResolution = {
  projectRoot: string;
  workspaceRoot: string;
};

type RealpathEntry = { value: string; checkedAt: number; checking: boolean };

/**
 * Real paths of existing files and folders, kept for the life of the process
 * and checked again off the event loop. The project registry normalizes every
 * root every few seconds, and on Windows one `realpathSync` of a project root
 * held the brain 19.7 s while the disk stalled (2026-11-04). Only the first lookup
 * of a path is synchronous. Later ones answer from memory and start one
 * asynchronous `realpath` (one per path, at most two at once, at most every
 * `REALPATH_RECHECK_MS` per path), which the next lookup then uses. A path
 * that does not exist is never kept, so a folder created later resolves at
 * once; one that disappears is dropped. Any other failure (a file held by a
 * scan) keeps the last good answer and checks again later.
 */
const realpathMemo = new Map<string, RealpathEntry>();
const REALPATH_RECHECK_MS = 2_000;
const REALPATH_MEMO_LIMIT = 1_024;
const REALPATH_MAX_CHECKS = 2;
let realpathChecksInFlight = 0;

function nameEquals(actual: string, expected: string): boolean {
  return process.platform === "win32"
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected;
}

function statStamp(stat: fs.Stats): string {
  return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
}

const DB_STAMP_SETTLE_MS = 2_000;

function bigIntStatOrNull(filePath: string): fs.BigIntStats | null {
  try {
    return fs.statSync(filePath, { bigint: true, throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

function dbFileStamp(stat: fs.BigIntStats): { stamp: string; changedAtMs: number } {
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
  return {
    stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    changedAtMs: Math.max(mtimeMs, ctimeMs),
  };
}

/** A completed move supersedes any async realpath check, even on a case-only rename. */
export function forgetProjectRealpath(root: string): void {
  realpathMemo.delete(pathKey(path.resolve(root)));
}

export function realpathIfExists(value: string): string {
  const resolved = path.resolve(value);
  const key = pathKey(resolved);
  const remembered = realpathMemo.get(key);
  if (remembered) {
    // Most recently used last, so a scan of many paths evicts the cold ones.
    realpathMemo.delete(key);
    realpathMemo.set(key, remembered);
    recheckRealpath(key, resolved, remembered);
    return remembered.value;
  }
  let real: string;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
  if (realpathMemo.size >= REALPATH_MEMO_LIMIT && !realpathMemo.has(key)) {
    const oldest = realpathMemo.keys().next().value;
    if (oldest !== undefined) realpathMemo.delete(oldest);
  }
  realpathMemo.set(key, { value: real, checkedAt: Date.now(), checking: false });
  return real;
}

function recheckRealpath(key: string, resolved: string, entry: RealpathEntry): void {
  if (entry.checking || realpathChecksInFlight >= REALPATH_MAX_CHECKS) return;
  if (Date.now() - entry.checkedAt < REALPATH_RECHECK_MS) return;
  entry.checking = true;
  realpathChecksInFlight += 1;
  // `fs.promises.realpath` is the native call, the same answer as `realpathSync.native`.
  fs.promises.realpath(resolved).then(
    (real) => {
      entry.value = real;
    },
    (error: NodeJS.ErrnoException) => {
      if ((error.code === "ENOENT" || error.code === "ENOTDIR") && realpathMemo.get(key) === entry) {
        realpathMemo.delete(key);
      }
    },
  ).finally(() => {
    entry.checking = false;
    entry.checkedAt = Date.now();
    realpathChecksInFlight -= 1;
  });
}

export function findAdeManagedWorktreeRoot(startDir: string): ProjectRootResolution | null {
  const resolved = realpathIfExists(startDir);
  const segments = resolved.split(path.sep);
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    // Either name: a moved project's `.ade/worktrees/x` resolves to `.daex/worktrees/x`.
    if (!isAdeDirName(segments[index] ?? "") || !nameEquals(segments[index + 1] ?? "", "worktrees")) continue;
    const worktreeName = segments[index + 2];
    if (!worktreeName) continue;
    const projectRoot = segments.slice(0, index).join(path.sep) || path.sep;
    const workspaceRoot = segments.slice(0, index + 3).join(path.sep) || path.sep;
    if (!hasAdeDirIn(projectRoot)) continue;
    return {
      projectRoot: realpathIfExists(projectRoot),
      workspaceRoot: realpathIfExists(workspaceRoot),
    };
  }
  return null;
}

export function parseGitDirPointer(content: string, worktreeRoot: string): string | null {
  const match = content.trim().match(/^gitdir:\s*(.+)$/);
  return match?.[1] ? path.resolve(worktreeRoot, match[1]) : null;
}

/**
 * The main checkout a `.git` pointer names by its shape alone
 * (`<main>/.git/worktrees/<name>`), for a worktree whose main checkout can't be
 * read now: its drive is unplugged, or this is WSL and the pointer is a Windows
 * path. Null for a submodule and for a bare repository's worktree, whose
 * pointer names no checkout. It proves no ownership: a caller that opens or
 * writes the folder checks that it is there.
 */
function mainCheckoutNamedByPointer(content: string, worktreeRoot: string): string | null {
  const pointer = content.trim().match(/^gitdir:\s*(.+)$/)?.[1];
  if (!pointer) return null;
  const foreign = process.platform !== "win32" && path.win32.isAbsolute(pointer) && !path.isAbsolute(pointer);
  const flavor = foreign ? path.win32 : path;
  const adminDir = foreign
    ? path.win32.normalize(pointer)
    // A relative Windows pointer has no `/`; a POSIX folder name can hold a `\`.
    : path.resolve(worktreeRoot, pointer.includes("/") ? pointer : pointer.replace(/\\/g, "/"));
  const worktreesDir = flavor.dirname(adminDir);
  const gitDir = flavor.dirname(worktreesDir);
  if (!nameEquals(flavor.basename(worktreesDir), "worktrees") || !nameEquals(flavor.basename(gitDir), ".git")) return null;
  return flavor.dirname(gitDir);
}

/** The admin directory a checkout's `.git` file points at; null when `.git` is not a file. */
export function readGitDirPointer(worktreeRoot: string): string | null {
  try {
    const gitPath = path.join(worktreeRoot, ".git");
    if (!fs.statSync(gitPath).isFile()) return null;
    return parseGitDirPointer(fs.readFileSync(gitPath, "utf8"), worktreeRoot);
  } catch {
    return null;
  }
}

type LinkedWorktreeGitResult = { adminDir: string; commonGitDir: string };
type LinkedWorktreeGitCacheEntry = {
  gitFileStamp: string;
  adminGitdirPath: string | null;
  adminGitdirStamp: string | null;
  adminCommondirPath: string | null;
  adminCommondirStamp: string | null;
  value: LinkedWorktreeGitResult | null;
};

const LINKED_WORKTREE_CACHE_LIMIT = 256;
const linkedWorktreeGitCache = new Map<string, LinkedWorktreeGitCacheEntry>();

function rememberLinkedWorktreeGit(key: string, entry: LinkedWorktreeGitCacheEntry): void {
  if (linkedWorktreeGitCache.size >= LINKED_WORKTREE_CACHE_LIMIT && !linkedWorktreeGitCache.has(key)) {
    const oldest = linkedWorktreeGitCache.keys().next().value;
    if (oldest !== undefined) linkedWorktreeGitCache.delete(oldest);
  }
  linkedWorktreeGitCache.set(key, entry);
}

/**
 * Where a linked worktree's Git data lives, read from its `.git` pointer
 * without spawning git. Git writes the pointer both ways — `<checkout>/.git`
 * names `<common>/worktrees/<name>`, whose `gitdir` file names the checkout's
 * `.git` back — and both are required, so a `.git` file that merely has the
 * right shape cannot claim a repository. The shared directory is the one the
 * admin directory sits in, also for a bare repository whose checkouts are all
 * worktrees. The admin directory's `commondir` file (Git always writes one now)
 * must name that same directory: a pointer to an admin directory outside any
 * repository could otherwise claim someone else's `.git` through it.
 */
function linkedWorktreeGit(worktreeRoot: string, preStatedGitFile?: fs.Stats): LinkedWorktreeGitResult | null {
  const gitPath = path.join(worktreeRoot, ".git");
  let gitStat = preStatedGitFile ?? null;
  if (!gitStat) {
    try {
      gitStat = fs.statSync(gitPath);
    } catch {
      return null;
    }
  }
  if (!gitStat.isFile()) return null;

  const key = pathKey(worktreeRoot);
  const gitFileStamp = statStamp(gitStat);
  const cached = linkedWorktreeGitCache.get(key);
  if (cached && cached.gitFileStamp === gitFileStamp) {
    let adminStamp: string | null = null;
    if (cached.adminGitdirPath) {
      try {
        adminStamp = statStamp(fs.statSync(cached.adminGitdirPath));
      } catch {
        adminStamp = null;
      }
    }
    let commondirStamp: string | null = null;
    if (cached.adminCommondirPath) {
      try {
        commondirStamp = statStamp(fs.statSync(cached.adminCommondirPath));
      } catch {
        commondirStamp = null;
      }
    }
    if (adminStamp === cached.adminGitdirStamp && commondirStamp === cached.adminCommondirStamp) {
      linkedWorktreeGitCache.delete(key);
      linkedWorktreeGitCache.set(key, cached);
      return cached.value;
    }
  }

  let adminDir: string | null = null;
  try {
    adminDir = parseGitDirPointer(fs.readFileSync(gitPath, "utf8"), worktreeRoot);
  } catch {
    return null;
  }
  if (!adminDir || !nameEquals(path.basename(path.dirname(adminDir)), "worktrees")) {
    rememberLinkedWorktreeGit(key, {
      gitFileStamp,
      adminGitdirPath: null,
      adminGitdirStamp: null,
      adminCommondirPath: null,
      adminCommondirStamp: null,
      value: null,
    });
    return null;
  }
  const adminGitdirPath = path.join(adminDir, "gitdir");
  const adminCommondirPath = path.join(adminDir, "commondir");
  let adminGitdirStamp: string | null = null;
  try {
    adminGitdirStamp = statStamp(fs.statSync(adminGitdirPath));
    const back = fs.readFileSync(adminGitdirPath, "utf8").trim();
    if (!back || !pathsEqual(
      realpathIfExists(path.resolve(adminDir, back)),
      realpathIfExists(gitPath),
    )) {
      rememberLinkedWorktreeGit(key, {
        gitFileStamp,
        adminGitdirPath,
        adminGitdirStamp,
        adminCommondirPath: null,
        adminCommondirStamp: null,
        value: null,
      });
      return null;
    }
  } catch {
    return null;
  }
  let commonGitDir = path.dirname(path.dirname(adminDir));
  let adminCommondirStamp: string | null = null;
  try {
    adminCommondirStamp = statStamp(fs.statSync(adminCommondirPath));
    const common = fs.readFileSync(adminCommondirPath, "utf8").trim();
    if (common) commonGitDir = path.resolve(adminDir, common);
  } catch {
    // Older Git without `commondir`: the admin directory sits in `<common>/worktrees/`.
  }
  const holdsAdminDir = pathsEqual(
    realpathIfExists(path.dirname(path.dirname(adminDir))),
    realpathIfExists(commonGitDir),
  );
  const value = holdsAdminDir ? { adminDir, commonGitDir } : null;
  rememberLinkedWorktreeGit(key, {
    gitFileStamp,
    adminGitdirPath,
    adminGitdirStamp,
    adminCommondirPath,
    adminCommondirStamp,
    value,
  });
  return value;
}

/** The shared Git directory of any checkout: a main checkout's `.git`, or a linked worktree's common dir. */
export function gitCommonDirOf(checkoutRoot: string): string | null {
  let stat: fs.Stats;
  const gitPath = path.join(checkoutRoot, ".git");
  try {
    stat = fs.statSync(gitPath);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return gitPath;
  return linkedWorktreeGit(checkoutRoot, stat)?.commonGitDir ?? null;
}

function mainCheckoutOf(git: LinkedWorktreeGitResult): string | null {
  return nameEquals(path.basename(git.commonGitDir), ".git") ? path.dirname(git.commonGitDir) : null;
}

/**
 * The main checkout that lists `worktreeRoot` as its worktree: the folder's
 * pointer and the repository's own record name each other. Null while that
 * record can't be read. For a caller that treats the folder as the main
 * checkout's; anyone can write a `.git` pointer.
 */
export function verifiedWorktreeParentRoot(worktreeRoot: string): string | null {
  const git = linkedWorktreeGit(worktreeRoot);
  return git ? mainCheckoutOf(git) : null;
}

/**
 * The main checkout a linked worktree belongs to: the folder holding the
 * shared `.git` directory. Null for a bare repository, which has no checkout.
 * While that folder can't be read, the one the pointer names: it may not be
 * there. That name is no proof (`verifiedWorktreeParentRoot`): it only says the
 * folder is no checkout of its own.
 */
export function linkedWorktreeParentRoot(worktreeRoot: string): string | null {
  const git = linkedWorktreeGit(worktreeRoot);
  if (git) return mainCheckoutOf(git);
  let content: string;
  try {
    const gitPath = path.join(worktreeRoot, ".git");
    if (!fs.statSync(gitPath).isFile()) return null;
    content = fs.readFileSync(gitPath, "utf8");
  } catch {
    return null;
  }
  const named = mainCheckoutNamedByPointer(content, worktreeRoot);
  if (!named) return null;
  const adminDir = parseGitDirPointer(content, worktreeRoot)!;
  try {
    fs.readFileSync(path.join(adminDir, "gitdir"));
    // It was read, and names another checkout: this folder is not its worktree.
    return null;
  } catch {
    return named;
  }
}

/**
 * `linkedWorktreeParentRoot` without a synchronous read, for a caller on an
 * event loop that must not wait on a slow disk. Null when the folder is a
 * checkout of its own, or is there and holds no `.git` (a lane's folder still
 * names its project by its path). A bare repository's worktree is one of its
 * own too: there is no main checkout. Undefined when its files don't say. A
 * main checkout that can't be read is still named, by the pointer: it may not
 * be there.
 */
export async function readLinkedWorktreeParentRoot(worktreeRoot: string): Promise<string | null | undefined> {
  let named: string | null = null;
  try {
    const gitPath = path.join(worktreeRoot, ".git");
    const gitStat = await fs.promises.stat(gitPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!gitStat) {
      // A drive unplugged just now reads the same: only a folder that is there answers.
      await fs.promises.stat(worktreeRoot);
      return worktreeParentFromPath(worktreeRoot)?.rootPath ?? null;
    }
    if (!gitStat.isFile()) return null;
    const content = await fs.promises.readFile(gitPath, "utf8");
    const adminDir = parseGitDirPointer(content, worktreeRoot);
    named = mainCheckoutNamedByPointer(content, worktreeRoot);
    // A submodule, or a checkout with its Git data in another folder.
    if (!adminDir || !nameEquals(path.basename(path.dirname(adminDir)), "worktrees")) return named;
    const back = (await fs.promises.readFile(path.join(adminDir, "gitdir"), "utf8")).trim();
    // It was read, so it answers from here on, not the pointer's shape.
    named = null;
    if (!back) return undefined;
    const [pointedBack, own] = await Promise.all([
      fs.promises.realpath(path.resolve(adminDir, back)),
      fs.promises.realpath(gitPath),
    ]);
    if (!pathsEqual(pointedBack, own)) return undefined;
    // Older Git wrote no `commondir`: the admin directory sits in `<common>/worktrees/`.
    const common = (await fs.promises.readFile(path.join(adminDir, "commondir"), "utf8").catch(() => "")).trim();
    const adminHolder = path.dirname(path.dirname(adminDir));
    const commonGitDir = common ? path.resolve(adminDir, common) : adminHolder;
    if (common) {
      // A `commondir` that names another repository proves nothing (`linkedWorktreeGit`).
      const [holder, shared] = await Promise.all([fs.promises.realpath(adminHolder), fs.promises.realpath(commonGitDir)]);
      if (!pathsEqual(holder, shared)) return undefined;
    }
    if (!nameEquals(path.basename(commonGitDir), ".git")) return null;
    const parent = await fs.promises.realpath(path.dirname(commonGitDir));
    return (await fs.promises.stat(parent)).isDirectory() ? parent : undefined;
  } catch {
    // Spelled as a read that works spells it, when the folder is there.
    return named === null ? undefined : fs.promises.realpath(named).catch(() => named);
  }
}

/**
 * The checkout root at or above `startDir` and its Git data. Null for a main
 * checkout (`.git` is a directory) or a folder outside any repository.
 */
function linkedWorktreeOf(startDir: string): { worktreeRoot: string; commonGitDir: string } | null {
  let cursor = startDir;
  while (true) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(path.join(cursor, ".git"));
    } catch {
      stat = null;
    }
    if (stat?.isDirectory()) return null;
    if (stat?.isFile()) {
      const git = linkedWorktreeGit(cursor, stat);
      return git ? { worktreeRoot: cursor, commonGitDir: git.commonGitDir } : null;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function hasAdeDatabase(root: string): boolean {
  return fs.existsSync(path.join(resolveProjectAdeDir(root), "ade.db"));
}

type ProjectLanePathsCacheEntry = {
  fingerprint: string;
  settled: boolean;
  /** Raw resolved paths from SQLite; resolved through `realpathIfExists` on hit so newly created symlinks/junctions match immediately. */
  candidates: string[];
};

const PROJECT_LANE_PATHS_CACHE_LIMIT = 256;
const projectLanePathsMemo = new Map<string, ProjectLanePathsCacheEntry>();

onForgetResolvedAdeDirs(() => {
  projectLanePathsMemo.clear();
  linkedWorktreeGitCache.clear();
  registeredProjectsCache = null;
});

/** The database files as they are now; it changes with every write. `settled` false: written a moment ago, so another write could leave the same stamp. */
export function adeDatabaseFingerprint(dbPath: string): { fingerprint: string; settled: boolean } | null {
  const mainStat = bigIntStatOrNull(dbPath);
  if (!mainStat) return null;
  const walStat = bigIntStatOrNull(`${dbPath}-wal`);
  const main = dbFileStamp(mainStat);
  const wal = walStat ? dbFileStamp(walStat) : null;
  const latestChangedAtMs = wal ? Math.max(main.changedAtMs, wal.changedAtMs) : main.changedAtMs;
  const settled = latestChangedAtMs <= Date.now() - DB_STAMP_SETTLE_MS;
  return {
    fingerprint: `${main.stamp}|${wal ? wal.stamp : "-"}`,
    settled,
  };
}

function readProjectLaneCandidates(projectRoot: string, dbPath: string, probe: { fingerprint: string; settled: boolean }): string[] | null {
  const key = pathKey(projectRoot);
  const cached = projectLanePathsMemo.get(key);
  // Only trust a cached SQLite lane list once the DB + WAL timestamps have settled
  // past DB_STAMP_SETTLE_MS, so same-tick in-place page rewrites and open NTFS
  // WAL handles can never serve stale lane ownership.
  if (cached && cached.fingerprint === probe.fingerprint && cached.settled && probe.settled) {
    projectLanePathsMemo.delete(key);
    projectLanePathsMemo.set(key, cached);
    return cached.candidates;
  }

  let db: ReturnType<typeof openReadOnlyDatabase> | null = null;
  try {
    db = openReadOnlyDatabase(dbPath);
    const candidates: string[] = [];
    if (hasTable(db, "lanes")) {
      const rows = db.prepare(
        "select worktree_path, attached_root_path from lanes where archived_at is null",
      ).all<{ worktree_path?: string | null; attached_root_path?: string | null }>();
      for (const row of rows) {
        for (const candidate of [row.worktree_path, row.attached_root_path]) {
          if (typeof candidate !== "string" || !candidate.trim()) continue;
          candidates.push(path.resolve(candidate));
        }
      }
    }
    if (projectLanePathsMemo.size >= PROJECT_LANE_PATHS_CACHE_LIMIT && !projectLanePathsMemo.has(key)) {
      const oldest = projectLanePathsMemo.keys().next().value;
      if (oldest !== undefined) projectLanePathsMemo.delete(oldest);
    }
    projectLanePathsMemo.set(key, { fingerprint: probe.fingerprint, settled: probe.settled, candidates });
    return candidates;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Whether the project database at `projectRoot` has a live lane rooted at `worktreeRoot`. */
function projectHasLaneAt(projectRoot: string, worktreeRoot: string): boolean {
  const dbPath = path.join(resolveProjectAdeDir(projectRoot), "ade.db");
  // Take the fingerprint BEFORE opening SQLite so a concurrent write leaves the
  // cache keyed to the older state (one extra read, never a stale answer).
  const probe = adeDatabaseFingerprint(dbPath);
  if (!probe) return false;
  const candidates = readProjectLaneCandidates(projectRoot, dbPath, probe);
  if (!candidates) return false;
  // Git and ADE can store `/var/...` while realpath resolves the same macOS
  // checkout as `/private/var/...`; resolve via `realpathIfExists` (O(1) memo,
  // never caches ENOENT) so newly created symlinks/junctions still match.
  return candidates.some((candidate) => pathsEqual(realpathIfExists(candidate), worktreeRoot));
}

let registeredProjectsCache: { filePath: string; stamp: string; roots: string[] } | null = null;

function parseRegisteredProjectRoots(raw: string): string[] {
  const parsed = JSON.parse(raw) as unknown;
  const projects = (parsed as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(projects)) return [];
  return projects
    .map((entry) => (entry && typeof entry === "object" ? (entry as { rootPath?: unknown }).rootPath : null))
    .filter((root): root is string => typeof root === "string" && root.trim().length > 0);
}

/** Project roots this machine has registered with ADE. Unreadable means none. */
function registeredProjectRoots(): string[] {
  const filePath = path.join(resolveMachineAdeDir(), "projects.json");
  try {
    const stamp = statStamp(fs.statSync(filePath));
    if (registeredProjectsCache && registeredProjectsCache.filePath === filePath && registeredProjectsCache.stamp === stamp) {
      return registeredProjectsCache.roots;
    }
    const roots = parseRegisteredProjectRoots(fs.readFileSync(filePath, "utf8"));
    registeredProjectsCache = { filePath, stamp, roots };
    return roots;
  } catch {
    return [];
  }
}

/**
 * The ADE projects a worktree of this repository could belong to: the main
 * checkout, then every registered project that shares the repository's Git
 * data. The second group is what finds the owner when the project is itself
 * a linked worktree, or the repository is bare.
 */
function candidateOwnerProjects(commonGitDir: string, worktreeRoot: string): string[] {
  const candidates: string[] = [];
  const add = (root: string) => {
    const resolved = realpathIfExists(root);
    if (pathsEqual(resolved, worktreeRoot) || candidates.some((known) => pathsEqual(known, resolved))) return;
    candidates.push(resolved);
  };
  if (nameEquals(path.basename(commonGitDir), ".git")) add(path.dirname(commonGitDir));
  const common = realpathIfExists(commonGitDir);
  for (const root of registeredProjectRoots()) {
    const rootCommon = gitCommonDirOf(root);
    if (rootCommon && pathsEqual(realpathIfExists(rootCommon), common)) add(root);
  }
  return candidates;
}

/**
 * A lane ADE created or adopted outside `<project>/.ade/worktrees/` — a sibling
 * `repo-worktrees/feature` folder, say — is still a git linked worktree of the
 * project. Without this, a repository that commits `.ade/ade.yaml` gives every
 * such checkout its own `.ade` folder, and the walk up for `.ade` reads the
 * checkout as a separate project: the CLI then opens (and creates) a second
 * `ade.db` there and the brain registers it as a project of its own.
 *
 * The owner is the project whose database lists this checkout as a lane. With
 * no such project, a checkout with no ADE database of its own belongs to the
 * main checkout when that is an ADE project. A linked worktree someone opened
 * on purpose as a standalone project (its own `ade.db`, nobody's lane) stays
 * its own project.
 */
export function findLinkedLaneWorktreeRoot(startDir: string): ProjectRootResolution | null {
  const linked = linkedWorktreeOf(realpathIfExists(startDir));
  if (!linked) return null;
  const worktreeRoot = realpathIfExists(linked.worktreeRoot);
  const candidates = candidateOwnerProjects(linked.commonGitDir, worktreeRoot).filter(hasAdeDatabase);
  const registeredOwner = candidates.find((root) => projectHasLaneAt(root, worktreeRoot));
  if (registeredOwner) return { projectRoot: registeredOwner, workspaceRoot: worktreeRoot };
  if (hasAdeDatabase(worktreeRoot)) return null;
  const main = verifiedWorktreeParentRoot(worktreeRoot);
  const mainProject = main ? candidates.find((root) => pathsEqual(root, realpathIfExists(main))) : undefined;
  return mainProject ? { projectRoot: mainProject, workspaceRoot: worktreeRoot } : null;
}

/**
 * Whether `startDir` is inside a git linked worktree that its parent ADE
 * project lists as a live lane, wherever that worktree lives on disk.
 */
export function isRegisteredLinkedLanePath(startDir: string): boolean {
  return registeredLinkedLaneOwner(startDir) !== null;
}

/** The project that lists the linked worktree at or above `startDir` as a live lane. */
function registeredLinkedLaneOwner(startDir: string): string | null {
  const linked = linkedWorktreeOf(realpathIfExists(startDir));
  if (!linked) return null;
  const worktreeRoot = realpathIfExists(linked.worktreeRoot);
  return candidateOwnerProjects(linked.commonGitDir, worktreeRoot)
    .find((root) => hasAdeDatabase(root) && projectHasLaneAt(root, worktreeRoot)) ?? null;
}

/**
 * The project a folder registers as. A lane folder is its project's, both
 * under `.ade/worktrees/` and anywhere else a project lists it as a lane, so
 * opening a lane does not register it as a second project. A linked worktree
 * no project lists keeps its own path: opening one standalone is allowed.
 */
export function normalizeProjectRootPath(rootPath: string): string {
  const managedWorktree = findAdeManagedWorktreeRoot(rootPath);
  if (managedWorktree) return managedWorktree.projectRoot;
  return registeredLinkedLaneOwner(rootPath) ?? realpathIfExists(rootPath);
}

/**
 * True when `rootPath` is a DAEX machine home (own or another install's, e.g. a
 * Windows profile seen from WSL or a real home seen from a dev brain) or a DAEX
 * Cloud Mac drive root (`~/drive`, which holds `~/drive/.ade` and template
 * scripts at `~/drive/.daex/{boot,env}.sh`), never a project root.
 */
export function isAdeInstallHome(
  rootPath: string,
  ownAdeDir = resolveMachineAdeDir(),
): boolean {
  const ownReal = realpathIfExists(ownAdeDir);
  if (ADE_DIR_NAMES.some((name) => {
    const adeDir = realpathIfExists(path.join(rootPath, name));
    return pathsEqual(adeDir, ownReal) || fs.existsSync(path.join(adeDir, "projects.json"));
  })) {
    return true;
  }
  const cloudScriptsDir = path.join(rootPath, ".daex");
  return !fs.existsSync(path.join(rootPath, ".git"))
    && fs.existsSync(path.join(cloudScriptsDir, "boot.sh"))
    && fs.existsSync(path.join(cloudScriptsDir, "env.sh"));
}

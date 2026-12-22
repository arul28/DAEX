import fs from "node:fs";
import path from "node:path";
import { hasTable, openReadOnlyDatabase } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { pathKey, pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { resolveMachineAdeDir } from "./machineLayout";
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
  rememberRealpath(key, real);
  return real;
}

function rememberRealpath(key: string, real: string): void {
  if (realpathMemo.size >= REALPATH_MEMO_LIMIT && !realpathMemo.has(key)) {
    const oldest = realpathMemo.keys().next().value;
    if (oldest !== undefined) realpathMemo.delete(oldest);
  }
  realpathMemo.set(key, { value: real, checkedAt: Date.now(), checking: false });
}

/** Async counterpart to {@link realpathIfExists}: resolves cold paths off the event loop. */
export async function realpathIfExistsAsync(value: string): Promise<string> {
  const resolved = path.resolve(value);
  const key = pathKey(resolved);
  const remembered = realpathMemo.get(key);
  if (remembered) {
    realpathMemo.delete(key);
    realpathMemo.set(key, remembered);
    recheckRealpath(key, resolved, remembered);
    return remembered.value;
  }
  try {
    const real = await fs.promises.realpath(resolved);
    rememberRealpath(key, real);
    return real;
  } catch {
    return resolved;
  }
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
    if (!isAdeDirName(segments[index] ?? "") || segments[index + 1] !== "worktrees") continue;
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
 * right shape cannot claim a repository. The shared directory comes from the
 * admin directory's `commondir` file when Git wrote one (it always does now),
 * which also covers a bare repository whose checkouts are all worktrees.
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
    if (adminStamp === cached.adminGitdirStamp) {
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
    rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath: null, adminGitdirStamp: null, value: null });
    return null;
  }
  const adminGitdirPath = path.join(adminDir, "gitdir");
  let adminGitdirStamp: string | null = null;
  try {
    adminGitdirStamp = statStamp(fs.statSync(adminGitdirPath));
    const back = fs.readFileSync(adminGitdirPath, "utf8").trim();
    if (!back || !pathsEqual(
      realpathIfExists(path.resolve(adminDir, back)),
      realpathIfExists(gitPath),
    )) {
      rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath, adminGitdirStamp, value: null });
      return null;
    }
  } catch {
    return null;
  }
  let commonGitDir = path.dirname(path.dirname(adminDir));
  try {
    const common = fs.readFileSync(path.join(adminDir, "commondir"), "utf8").trim();
    if (common) commonGitDir = path.resolve(adminDir, common);
  } catch {
    // Older Git without `commondir`: the admin directory sits in `<common>/worktrees/`.
  }
  const value = { adminDir, commonGitDir };
  rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath, adminGitdirStamp, value });
  return value;
}

async function linkedWorktreeGitAsync(
  worktreeRoot: string,
  preStatedGitFile?: fs.Stats,
): Promise<LinkedWorktreeGitResult | null> {
  const gitPath = path.join(worktreeRoot, ".git");
  let gitStat = preStatedGitFile ?? null;
  if (!gitStat) {
    try {
      gitStat = await fs.promises.stat(gitPath);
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
        adminStamp = statStamp(await fs.promises.stat(cached.adminGitdirPath));
      } catch {
        adminStamp = null;
      }
    }
    if (adminStamp === cached.adminGitdirStamp) {
      linkedWorktreeGitCache.delete(key);
      linkedWorktreeGitCache.set(key, cached);
      return cached.value;
    }
  }

  let adminDir: string | null = null;
  try {
    adminDir = parseGitDirPointer(await fs.promises.readFile(gitPath, "utf8"), worktreeRoot);
  } catch {
    return null;
  }
  if (!adminDir || !nameEquals(path.basename(path.dirname(adminDir)), "worktrees")) {
    rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath: null, adminGitdirStamp: null, value: null });
    return null;
  }
  const adminGitdirPath = path.join(adminDir, "gitdir");
  let adminGitdirStamp: string | null = null;
  try {
    adminGitdirStamp = statStamp(await fs.promises.stat(adminGitdirPath));
    const back = (await fs.promises.readFile(adminGitdirPath, "utf8")).trim();
    if (!back) {
      rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath, adminGitdirStamp, value: null });
      return null;
    }
    const [resolvedBack, resolvedGitPath] = await Promise.all([
      realpathIfExistsAsync(path.resolve(adminDir, back)),
      realpathIfExistsAsync(gitPath),
    ]);
    if (!pathsEqual(resolvedBack, resolvedGitPath)) {
      rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath, adminGitdirStamp, value: null });
      return null;
    }
  } catch {
    return null;
  }
  let commonGitDir = path.dirname(path.dirname(adminDir));
  try {
    const common = (await fs.promises.readFile(path.join(adminDir, "commondir"), "utf8")).trim();
    if (common) commonGitDir = path.resolve(adminDir, common);
  } catch {
    // Older Git without `commondir`: the admin directory sits in `<common>/worktrees/`.
  }
  const value = { adminDir, commonGitDir };
  rememberLinkedWorktreeGit(key, { gitFileStamp, adminGitdirPath, adminGitdirStamp, value });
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

async function gitCommonDirOfAsync(checkoutRoot: string): Promise<string | null> {
  const gitPath = path.join(checkoutRoot, ".git");
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(gitPath);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return gitPath;
  return (await linkedWorktreeGitAsync(checkoutRoot, stat))?.commonGitDir ?? null;
}

/**
 * The main checkout a linked worktree belongs to: the folder holding the
 * shared `.git` directory. Null for a bare repository, which has no checkout.
 */
export function linkedWorktreeParentRoot(worktreeRoot: string): string | null {
  const git = linkedWorktreeGit(worktreeRoot);
  if (!git || !nameEquals(path.basename(git.commonGitDir), ".git")) return null;
  return path.dirname(git.commonGitDir);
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

async function linkedWorktreeOfAsync(startDir: string): Promise<{ worktreeRoot: string; commonGitDir: string } | null> {
  let cursor = startDir;
  while (true) {
    let stat: fs.Stats | null = null;
    try {
      stat = await fs.promises.stat(path.join(cursor, ".git"));
    } catch {
      stat = null;
    }
    if (stat?.isDirectory()) return null;
    if (stat?.isFile()) {
      const git = await linkedWorktreeGitAsync(cursor, stat);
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

async function hasAdeDatabaseAsync(root: string): Promise<boolean> {
  const adeDir = resolveProjectAdeDir(root);
  try {
    await fs.promises.access(path.join(adeDir, "ade.db"));
    return true;
  } catch {
    return false;
  }
}

type ProjectLanePathsCacheEntry = {
  fingerprint: string;
  paths: Set<string>;
};

const PROJECT_LANE_PATHS_CACHE_LIMIT = 256;
const projectLanePathsMemo = new Map<string, ProjectLanePathsCacheEntry>();

onForgetResolvedAdeDirs(() => {
  projectLanePathsMemo.clear();
  linkedWorktreeGitCache.clear();
  registeredProjectsCache = null;
});

function adeDatabaseFingerprint(dbPath: string): string | null {
  let main: fs.Stats;
  try {
    main = fs.statSync(dbPath);
  } catch {
    return null;
  }
  let wal: fs.Stats | null = null;
  try {
    wal = fs.statSync(`${dbPath}-wal`);
  } catch {
    wal = null;
  }
  return `${main.mtimeMs}:${main.size}:${wal ? wal.mtimeMs : "-"}:${wal ? wal.size : "-"}`;
}

async function adeDatabaseFingerprintAsync(dbPath: string): Promise<string | null> {
  let main: fs.Stats;
  try {
    main = await fs.promises.stat(dbPath);
  } catch {
    return null;
  }
  let wal: fs.Stats | null = null;
  try {
    wal = await fs.promises.stat(`${dbPath}-wal`);
  } catch {
    wal = null;
  }
  return `${main.mtimeMs}:${main.size}:${wal ? wal.mtimeMs : "-"}:${wal ? wal.size : "-"}`;
}

function readProjectLanePaths(projectRoot: string, dbPath: string, fingerprint: string): Set<string> | null {
  const key = pathKey(projectRoot);
  const cached = projectLanePathsMemo.get(key);
  if (cached && cached.fingerprint === fingerprint) {
    projectLanePathsMemo.delete(key);
    projectLanePathsMemo.set(key, cached);
    return cached.paths;
  }

  let db: ReturnType<typeof openReadOnlyDatabase> | null = null;
  try {
    db = openReadOnlyDatabase(dbPath);
    const paths = new Set<string>();
    if (hasTable(db, "lanes")) {
      const rows = db.prepare(
        "select worktree_path, attached_root_path from lanes where archived_at is null",
      ).all<{ worktree_path?: string | null; attached_root_path?: string | null }>();
      for (const row of rows) {
        for (const candidate of [row.worktree_path, row.attached_root_path]) {
          if (typeof candidate !== "string" || !candidate.trim()) continue;
          // Git and ADE can store `/var/...` while realpath resolves the same
          // macOS checkout as `/private/var/...`; compare both in realpath space.
          paths.add(pathKey(realpathIfExists(path.resolve(candidate))));
        }
      }
    }
    if (projectLanePathsMemo.size >= PROJECT_LANE_PATHS_CACHE_LIMIT && !projectLanePathsMemo.has(key)) {
      const oldest = projectLanePathsMemo.keys().next().value;
      if (oldest !== undefined) projectLanePathsMemo.delete(oldest);
    }
    projectLanePathsMemo.set(key, { fingerprint, paths });
    return paths;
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
  const fingerprint = adeDatabaseFingerprint(dbPath);
  if (!fingerprint) return false;
  const paths = readProjectLanePaths(projectRoot, dbPath, fingerprint);
  return paths ? paths.has(pathKey(worktreeRoot)) : false;
}

async function projectHasLaneAtAsync(projectRoot: string, worktreeRoot: string): Promise<boolean> {
  const dbPath = path.join(resolveProjectAdeDir(projectRoot), "ade.db");
  const fingerprint = await adeDatabaseFingerprintAsync(dbPath);
  if (!fingerprint) return false;
  const paths = readProjectLanePaths(projectRoot, dbPath, fingerprint);
  return paths ? paths.has(pathKey(worktreeRoot)) : false;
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

async function registeredProjectRootsAsync(): Promise<string[]> {
  const filePath = path.join(resolveMachineAdeDir(), "projects.json");
  try {
    const stamp = statStamp(await fs.promises.stat(filePath));
    if (registeredProjectsCache && registeredProjectsCache.filePath === filePath && registeredProjectsCache.stamp === stamp) {
      return registeredProjectsCache.roots;
    }
    const roots = parseRegisteredProjectRoots(await fs.promises.readFile(filePath, "utf8"));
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

async function candidateOwnerProjectsAsync(commonGitDir: string, worktreeRoot: string): Promise<string[]> {
  const candidates: string[] = [];
  const add = async (root: string) => {
    const resolved = await realpathIfExistsAsync(root);
    if (pathsEqual(resolved, worktreeRoot) || candidates.some((known) => pathsEqual(known, resolved))) return;
    candidates.push(resolved);
  };
  if (nameEquals(path.basename(commonGitDir), ".git")) await add(path.dirname(commonGitDir));
  const [common, registered] = await Promise.all([
    realpathIfExistsAsync(commonGitDir),
    registeredProjectRootsAsync(),
  ]);
  for (const root of registered) {
    const rootCommon = await gitCommonDirOfAsync(root);
    if (rootCommon && pathsEqual(await realpathIfExistsAsync(rootCommon), common)) await add(root);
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
  const main = linkedWorktreeParentRoot(worktreeRoot);
  const mainProject = main ? candidates.find((root) => pathsEqual(root, realpathIfExists(main))) : undefined;
  return mainProject ? { projectRoot: mainProject, workspaceRoot: worktreeRoot } : null;
}

export async function findAdeManagedWorktreeRootAsync(startDir: string): Promise<ProjectRootResolution | null> {
  const resolved = await realpathIfExistsAsync(startDir);
  const segments = resolved.split(path.sep);
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    if (!isAdeDirName(segments[index] ?? "") || segments[index + 1] !== "worktrees") continue;
    const worktreeName = segments[index + 2];
    if (!worktreeName) continue;
    const projectRoot = segments.slice(0, index).join(path.sep) || path.sep;
    const workspaceRoot = segments.slice(0, index + 3).join(path.sep) || path.sep;
    let hasAdeDir = false;
    for (const dirName of ADE_DIR_NAMES) {
      try {
        await fs.promises.access(path.join(projectRoot, dirName));
        hasAdeDir = true;
        break;
      } catch {
        // try next
      }
    }
    if (!hasAdeDir) continue;
    const [realProject, realWorkspace] = await Promise.all([
      realpathIfExistsAsync(projectRoot),
      realpathIfExistsAsync(workspaceRoot),
    ]);
    return { projectRoot: realProject, workspaceRoot: realWorkspace };
  }
  return null;
}

export async function findLinkedLaneWorktreeRootAsync(startDir: string): Promise<ProjectRootResolution | null> {
  const linked = await linkedWorktreeOfAsync(await realpathIfExistsAsync(startDir));
  if (!linked) return null;
  const worktreeRoot = await realpathIfExistsAsync(linked.worktreeRoot);
  const rawCandidates = await candidateOwnerProjectsAsync(linked.commonGitDir, worktreeRoot);
  const candidates: string[] = [];
  for (const root of rawCandidates) {
    if (await hasAdeDatabaseAsync(root)) candidates.push(root);
  }
  for (const root of candidates) {
    if (await projectHasLaneAtAsync(root, worktreeRoot)) {
      return { projectRoot: root, workspaceRoot: worktreeRoot };
    }
  }
  if (await hasAdeDatabaseAsync(worktreeRoot)) return null;
  const git = await linkedWorktreeGitAsync(worktreeRoot);
  const main = git && nameEquals(path.basename(git.commonGitDir), ".git") ? path.dirname(git.commonGitDir) : null;
  const mainReal = main ? await realpathIfExistsAsync(main) : null;
  const mainProject = mainReal ? candidates.find((root) => pathsEqual(root, mainReal)) : undefined;
  return mainProject ? { projectRoot: mainProject, workspaceRoot: worktreeRoot } : null;
}

/**
 * Whether `startDir` is inside a git linked worktree that its parent ADE
 * project lists as a live lane, wherever that worktree lives on disk.
 */
export function isRegisteredLinkedLanePath(startDir: string): boolean {
  return registeredLinkedLaneOwner(startDir) !== null;
}

export async function isRegisteredLinkedLanePathAsync(startDir: string): Promise<boolean> {
  return (await registeredLinkedLaneOwnerAsync(startDir)) !== null;
}

/** The project that lists the linked worktree at or above `startDir` as a live lane. */
function registeredLinkedLaneOwner(startDir: string): string | null {
  const linked = linkedWorktreeOf(realpathIfExists(startDir));
  if (!linked) return null;
  const worktreeRoot = realpathIfExists(linked.worktreeRoot);
  return candidateOwnerProjects(linked.commonGitDir, worktreeRoot)
    .find((root) => hasAdeDatabase(root) && projectHasLaneAt(root, worktreeRoot)) ?? null;
}

async function registeredLinkedLaneOwnerAsync(startDir: string): Promise<string | null> {
  const linked = await linkedWorktreeOfAsync(await realpathIfExistsAsync(startDir));
  if (!linked) return null;
  const worktreeRoot = await realpathIfExistsAsync(linked.worktreeRoot);
  const candidates = await candidateOwnerProjectsAsync(linked.commonGitDir, worktreeRoot);
  for (const root of candidates) {
    if ((await hasAdeDatabaseAsync(root)) && (await projectHasLaneAtAsync(root, worktreeRoot))) {
      return root;
    }
  }
  return null;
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

/** Async counterpart to {@link normalizeProjectRootPath}. */
export async function normalizeProjectRootPathAsync(rootPath: string): Promise<string> {
  const managedWorktree = await findAdeManagedWorktreeRootAsync(rootPath);
  if (managedWorktree) return managedWorktree.projectRoot;
  return (await registeredLinkedLaneOwnerAsync(rootPath)) ?? (await realpathIfExistsAsync(rootPath));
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

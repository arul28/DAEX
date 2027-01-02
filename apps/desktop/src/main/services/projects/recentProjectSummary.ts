import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import type { RecentProjectSummary } from "../../../shared/types";
import type { RecentProjectRemote } from "../state/globalState";
import { NOT_A_VERIFY_LANE_SQL } from "../../../shared/laneCreator";
import { hasColumn, hasTable, openReadOnlyDatabase } from "./readOnlySqlite";
import { readOriginRemoteUrlFromGitConfig } from "./repoProjectResolver";
import { resolveGitMetadataDirectory, resolveGitMetadataDirectoryAsync, resolveWorktreeParentRef } from "./worktreeParent";
import { canonicalGitOriginUrl, resolveCanonicalGitOrigin } from "../github/githubSshAlias";
import {
  mobileProjectRepositoryIdentityFromGitOrigin,
  type SyncMobileProjectRepositoryIdentity,
} from "../../../shared/syncMobileProjectIdentity";
import { execFileAuto } from "../shared/offThreadSpawn";

type RecentProjectEntry = {
  rootPath: string;
  displayName: string;
  lastOpenedAt: string;
  remote?: RecentProjectRemote;
  pinned?: boolean;
};

export type RecentProjectInspection = {
  summary: RecentProjectSummary;
  projectId: string | null;
  defaultBaseRef: string | null;
};

type LaneCountRow = {
  lane_type: string | null;
  worktree_path: string | null;
  attached_root_path: string | null;
};

function normalizePath(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? path.resolve(trimmed) : null;
}

/**
 * A lane reduced to the only thing counting it needs: whether it is the
 * project's primary lane (counted by the root's own existence) or which path
 * has to be on disk for it to count.
 *
 * Keeping the *path* rather than a resolved boolean is what lets the count be
 * recomputed on every call while the database read behind it stays memoized:
 * a lane worktree deleted anywhere on disk still drops out immediately, with
 * no database open or query involved. (The call still fingerprints the
 * database first, which is two `statSync` calls.)
 */
type CountedLane = {
  isPrimary: boolean;
  candidatePath: string | null;
};

function countedLane(row: LaneCountRow): CountedLane {
  if ((row.lane_type ?? "").trim() === "primary") {
    return { isPrimary: true, candidatePath: null };
  }
  return {
    isPrimary: false,
    candidatePath: normalizePath(row.worktree_path) ?? normalizePath(row.attached_root_path),
  };
}

function laneExistsOnDisk(lane: CountedLane, projectRoot: string): boolean {
  if (lane.isPrimary) {
    return fs.existsSync(projectRoot);
  }
  return lane.candidatePath ? fs.existsSync(lane.candidatePath) : false;
}

function countLiveLanes(lanes: CountedLane[], projectRoot: string): number | null {
  let count = 0;
  for (const lane of lanes) {
    if (laneExistsOnDisk(lane, projectRoot)) count += 1;
  }
  return count > 0 ? count : null;
}

type AdeProjectInspection = {
  projectId: string | null;
  defaultBaseRef: string | null;
  laneCount: number | null;
};

const EMPTY_ADE_PROJECT: AdeProjectInspection = {
  projectId: null,
  defaultBaseRef: null,
  laneCount: null,
};

type AdeProjectMemoEntry = {
  fingerprint: string;
  projectId: string | null;
  defaultBaseRef: string | null;
  /** `null` when the database has no `lanes` table at all. */
  lanes: CountedLane[] | null;
};

// The database-opening callers are project-context creation (`main.ts`
// `recentProjectInspectionForRoot`, which inspects every recent to find the one
// it wants) and the mobile/web project catalog, so a user with a few dozen
// registered projects opens every project database repeatedly. The window's own
// recent-projects list is NOT one of them: it goes through `projectListRecent`
// -> `toShallowRecentProjectSummary` behind a 5s TTL and never opens a
// database. The open is the whole cost of a summary (measured ~2.6ms per
// project with a database, ~0.05ms without); the queries behind it and the
// per-lane disk checks are noise. Memoize the read, never the count.
const ADE_PROJECT_MEMO_LIMIT = 256;
const adeProjectMemo = new Map<string, AdeProjectMemoEntry>();

/**
 * Every errno means "treat this file as absent", deliberately and with no log
 * line: ENOENT is the designed path (most projects have no `.ade/ade.db`) and
 * fires for every project on every pass, and this module carries no logger. An
 * unexpected code (EACCES, EIO) degrades exactly the way `readGitOriginUrl`
 * below already degrades on an unreadable git config — and, like the main-file
 * stat failing, it can only ever cause a re-read, never a stale answer.
 */
function statOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Identity of a project database's *contents* for memo purposes, or `null`
 * when there is no database to read.
 *
 * ADE opens these stores in WAL mode, which splits a write across two files in
 * a way that makes either half alone insufficient:
 *
 * - While a writer holds the store open, a commit appends to `ade.db-wal` and
 *   leaves `ade.db`'s mtime and size completely untouched. A fingerprint built
 *   from `ade.db` alone would keep serving the lane count from before the
 *   commit — the exact staleness this memo must not have.
 * - When that writer closes (or the WAL is reset), the checkpoint moves those
 *   bytes into `ade.db` and removes the WAL. So `ade.db` alone would catch the
 *   close but miss everything in between, and the WAL alone would miss the
 *   close.
 *
 * Absence is part of the value rather than a skipped term, so a WAL appearing
 * or vanishing is itself a change.
 *
 * (mtime, size) is a heuristic, not a content hash — a hash would require the
 * database open this memo exists to avoid. It is sufficient on a local
 * filesystem with sub-second mtime resolution; a coarse or network filesystem
 * can under-invalidate, which is the same assumption `readGitOriginUrl` below
 * already makes.
 */
function adeDatabaseFingerprint(dbPath: string): string | null {
  const main = statOrNull(dbPath);
  if (!main) return null;
  const wal = statOrNull(`${dbPath}-wal`);
  return [main.mtimeMs, main.size, wal ? wal.mtimeMs : "-", wal ? wal.size : "-"].join(":");
}

/**
 * Recomputes the disk-dependent half of a memoized read. Cheap: one
 * `existsSync` per non-archived lane, against a database open it replaces.
 */
function materializeAdeProject(projectRoot: string, memo: AdeProjectMemoEntry): AdeProjectInspection {
  return {
    projectId: memo.projectId,
    defaultBaseRef: memo.defaultBaseRef,
    laneCount: memo.lanes === null ? null : countLiveLanes(memo.lanes, projectRoot),
  };
}

function inspectAdeProject(projectRoot: string): AdeProjectInspection {
  const dbPath = resolveAdeLayout(projectRoot).dbPath;
  // The fingerprint is taken *before* the read on purpose. A write that lands
  // in between leaves the entry keyed to the older state, so the next call
  // sees a mismatch and reads again — one wasted read, never a stale answer.
  // Taking it after the read would key fresh bytes to the newer state and
  // serve them forever.
  const fingerprint = adeDatabaseFingerprint(dbPath);
  if (fingerprint === null) return EMPTY_ADE_PROJECT;

  const memoized = adeProjectMemo.get(projectRoot);
  if (memoized && memoized.fingerprint === fingerprint) {
    return materializeAdeProject(projectRoot, memoized);
  }

  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    const hasProjectsTable = hasTable(db, "projects");
    const hasLanesTable = hasTable(db, "lanes");

    const projectRow = hasProjectsTable
      ? db.prepare(
        `
          select id, default_base_ref as defaultBaseRef
          from projects
          where root_path = ?
          order by last_opened_at desc, created_at desc
          limit 1
        `,
      ).get<{ id?: string; defaultBaseRef?: string | null }>(projectRoot)
        ?? db.prepare(
          `
            select id, default_base_ref as defaultBaseRef
            from projects
            order by last_opened_at desc, created_at desc
            limit 1
          `,
        ).get<{ id?: string; defaultBaseRef?: string | null }>()
      : null;

    const lanes = hasLanesTable
      ? db.prepare(
        `
          select lane_type, worktree_path, attached_root_path
          from lanes
          where coalesce(status, 'active') != 'archived'
            and archived_at is null
            ${hasColumn(db, "lanes", "created_by_json") ? `and ${NOT_A_VERIFY_LANE_SQL}` : ""}
        `,
      ).all<LaneCountRow>().map(countedLane)
      : null;

    const entry: AdeProjectMemoEntry = {
      fingerprint,
      projectId: projectRow?.id ?? null,
      defaultBaseRef: projectRow?.defaultBaseRef ?? null,
      lanes,
    };
    // Only successful reads are memoized, so a transient open failure is
    // retried on the next call instead of being pinned for the process.
    // Bounded like the neighbouring caches in this folder, and — unlike them —
    // evicting the oldest root rather than clearing the map: this memo exists
    // to avoid database opens, so dropping every entry at once is the one
    // failure mode it should not have. The key space is already bounded by the
    // registered projects, so this is a backstop rather than a working limit.
    if (adeProjectMemo.size >= ADE_PROJECT_MEMO_LIMIT) {
      const oldestRoot = adeProjectMemo.keys().next().value;
      if (oldestRoot !== undefined) adeProjectMemo.delete(oldestRoot);
    }
    adeProjectMemo.set(projectRoot, entry);
    return materializeAdeProject(projectRoot, entry);
  } catch {
    return EMPTY_ADE_PROJECT;
  } finally {
    db?.close();
  }
}

function readGitLaneCount(projectRoot: string): number | undefined {
  try {
    const actualGitDir = resolveGitMetadataDirectory(projectRoot);
    if (!actualGitDir) return undefined;

    let laneCount = 1;
    const worktreesPath = path.join(actualGitDir, "worktrees");
    if (fs.existsSync(worktreesPath)) {
      laneCount += fs.readdirSync(worktreesPath, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory())
        .length;
    }
    return laneCount;
  } catch {
    return undefined;
  }
}

/**
 * Undecorates a git-config value: git strips surrounding quotes and honours
 * `\` escapes inside them, and treats an unquoted `;` or `#` as the start of a
 * trailing comment. Leaving either in place corrupts the origin URL, and the
 * origin URL is what decides whether two checkouts are the same repository.
 */
export function cleanGitConfigValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("\"")) {
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const char = trimmed[i];
      if (char === "\\" && i + 1 < trimmed.length) {
        out += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (char === "\"") break;
      out += char;
    }
    return out.trim() || null;
  }
  const commentIdx = trimmed.search(/[;#]/);
  const value = (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
  return value || null;
}

/**
 * `origin`'s url from raw git-config text.
 *
 * Section scanning is delegated to the line-based parser the repo resolver
 * already uses, which anchors on whole `[...]` lines (so an indented
 * `  [remote "upstream"]` still ends origin's section) and case-folds the
 * section name. Only value undecoration is added on top.
 */
export function parseGitOriginUrlFromConfig(configText: string): string | null {
  const raw = readOriginRemoteUrlFromGitConfig(configText);
  return raw ? cleanGitConfigValue(raw) : null;
}

/**
 * The directory whose `config` holds a checkout's remotes.
 *
 * A linked worktree's metadata dir contains a `commondir` pointer to the
 * repository-wide Git directory, whose config owns the remotes. Reading that
 * pointer works for ordinary `.git` directories, bare repositories, and
 * separately named Git directories without guessing from path basenames.
 *
 * The path-shape check remains only as a compatibility fallback for incomplete
 * metadata (including older synthetic fixtures). It is deliberately strict: a
 * repo that merely lives under a folder named `worktrees` must not be
 * truncated to that folder's parent, and a submodule nested inside a linked
 * worktree must keep its own config.
 */
export function resolveGitConfigDirectory(gitDir: string): string {
  try {
    const rawCommonDir = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (rawCommonDir) return path.resolve(gitDir, rawCommonDir);
  } catch {
    // Fall through to the legacy path-shape check.
  }

  return fallbackGitConfigDirectory(gitDir);
}

function fallbackGitConfigDirectory(gitDir: string): string {
  const parent = path.dirname(gitDir);
  if (path.basename(parent) !== "worktrees") return gitDir;
  const commonGitDir = path.dirname(parent);
  if (path.basename(commonGitDir) !== ".git") return gitDir;
  return commonGitDir;
}

type GitOriginCacheEntry = {
  configPath: string;
  mtimeMs: number;
  url: string | null;
  /** When the config file was last stat'ed for this entry (`Date.now()`). */
  checkedAt: number;
};

/** How long a git origin answer stands before the config file is checked again. */
const GIT_ORIGIN_RECHECK_MS = 5_000;

// Recents are re-summarized on every focus and every project change. The config
// file is small, but re-reading and re-parsing one per recent on every pass is
// pure waste when it almost never changes — key on its mtime.
const GIT_ORIGIN_CACHE_LIMIT = 256;
const gitOriginCache = new Map<string, GitOriginCacheEntry>();

/**
 * The origin URL from the checkout's git config file, without starting git.
 * `undefined` whenever the file alone may not give git's answer: no readable
 * config, no origin URL in it (a global config can still name one), more than
 * one (git takes the last), a value git would decode (quotes, an inline
 * comment, an escape), includes (an `[include]` or `[includeIf]` can replace
 * it), or per-worktree config (`extensions.worktreeConfig`).
 */
export function readGitOriginUrlWithoutGit(projectRoot: string): string | undefined {
  try {
    const gitDir = resolveGitMetadataDirectory(projectRoot);
    return gitDir ? originFromConfig(readCheckoutGitConfig(gitDir)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the config files rule an origin out, without starting git: the
 * checkout's own is readable, sends git to no other file and has no origin
 * section in any spelling, and the global and system ones can't name a remote.
 * False means "cannot tell", not "there is an origin".
 */
export function checkoutConfigRulesOutOrigin(projectRoot: string): boolean {
  const gitDir = resolveGitMetadataDirectory(projectRoot);
  const config = gitDir ? readCheckoutGitConfig(gitDir) : null;
  return config?.text != null
    && !/\[\s*include|\bworktreeConfig\b|\[\s*remote[\s."]+origin\b/i.test(config.text)
    && inspectGitConfigsSync(config).globalHasNoRemote;
}

/** The same config-only answers for a whole RPC list, off the event loop. */
export async function readCheckoutOrigins(projectRoot: string): Promise<{ simple?: string; raw?: string | null }> {
  try {
    const config = await readCheckoutGitConfigAsync(projectRoot);
    if (!config || config.text == null) return {};
    return {
      simple: originFromConfig(config),
      raw: parseGitOriginUrlFromConfig(config.text),
    };
  } catch {
    return {};
  }
}

type CheckoutGitConfig = {
  configPath: string;
  /** Null when the file is missing or unreadable. */
  text: string | null;
  /** False when git reads more than this file (includes, per-worktree config). */
  selfContained: boolean;
};

const GIT_CONFIG_INDIRECTION = /^\s*\[\s*include|^\s*worktreeConfig\s*=\s*true\b/im;
const GIT_CONFIG_REMOTE_SECTION = /^\s*\[\s*remote\b/im;

function isGitConfigNoSystem(): boolean {
  const raw = process.env.GIT_CONFIG_NOSYSTEM?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function hasGitConfigEnvOverrides(): boolean {
  if (process.env.GIT_CONFIG_PARAMETERS?.trim() || process.env.GIT_CONFIG_SYSTEM?.trim()) return true;
  const count = Number(process.env.GIT_CONFIG_COUNT);
  return Number.isFinite(count) && count > 0;
}

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function classifyGlobalGitConfigText(text: string): { indirection: boolean; hasRemote: boolean } {
  return {
    indirection: GIT_CONFIG_INDIRECTION.test(text),
    hasRemote: GIT_CONFIG_REMOTE_SECTION.test(text),
  };
}

type GitOriginSpawnAnswer = {
  /** The config files as they were when git was asked (`GitConfigInspection.files`). */
  files: string;
  url: string | null;
  /** git timed out or would not start, so `url` is no answer. */
  failed: boolean;
  /** Stands until `files` changes. Otherwise it stands for `GIT_ORIGIN_RECHECK_MS`. */
  lasting: boolean;
  checkedAt: number;
};

/** What `git config --get remote.origin.url` said for a checkout. */
const gitOriginSpawnCache = new Map<string, GitOriginSpawnAnswer>();

/**
 * git's last answer for a checkout, while it still stands. Starting git costs
 * 30-40 ms (up to the 5 s timeout) and can block the main process, so an answer
 * that also depends on files this module does not read (`[include]`,
 * per-worktree config), or a failure, stands for a few seconds too.
 */
function standingGitOriginAnswer(projectRoot: string, inspection: GitConfigInspection): GitOriginSpawnAnswer | null {
  const answer = gitOriginSpawnCache.get(projectRoot);
  if (!answer || answer.files !== inspection.files) return null;
  if (answer.lasting && inspection.filesTellAll) return answer;
  return Date.now() - answer.checkedAt < GIT_ORIGIN_RECHECK_MS ? answer : null;
}

function rememberGitOriginAnswer(
  projectRoot: string,
  inspection: GitConfigInspection,
  answer: { url: string | null; failed: boolean },
): void {
  if (gitOriginSpawnCache.size >= GIT_ORIGIN_CACHE_LIMIT) gitOriginSpawnCache.clear();
  gitOriginSpawnCache.set(projectRoot, {
    ...answer,
    files: inspection.files,
    lasting: inspection.filesTellAll && !answer.failed,
    checkedAt: Date.now(),
  });
}

export function globalGitConfigFiles(): string[] {
  // git finds the global file through HOME; on Windows os.homedir() reads
  // USERPROFILE, which Git Bash and some setups point elsewhere.
  const home = process.env.HOME?.trim() || os.homedir();
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  return [
    process.env.GIT_CONFIG_GLOBAL?.trim() || path.join(home, ".gitconfig"),
    path.join(xdgConfigHome, "git", "config"),
  ];
}

function readCheckoutGitConfig(gitDir: string): CheckoutGitConfig {
  const configPath = path.join(resolveGitConfigDirectory(gitDir), "config");
  let text: string | null = null;
  try {
    // Reading a FIFO here would freeze the whole process.
    if (fs.statSync(configPath).isFile()) text = fs.readFileSync(configPath, "utf8");
  } catch {
    // No readable config: git reads only the global files.
  }
  return { configPath, text, selfContained: text == null || !GIT_CONFIG_INDIRECTION.test(text) };
}

async function readCheckoutGitConfigAsync(projectRoot: string): Promise<CheckoutGitConfig | null> {
  const gitDir = await resolveGitMetadataDirectoryAsync(projectRoot);
  if (!gitDir) return null;
  const common = await fs.promises.readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
  const directory = common.trim() ? path.resolve(gitDir, common.trim()) : fallbackGitConfigDirectory(gitDir);
  const configPath = path.join(directory, "config");
  let text: string | null = null;
  try {
    const stat = await fs.promises.stat(configPath);
    if (stat.isFile()) {
      text = await fs.promises.readFile(configPath, "utf8");
    }
  } catch {
    // No readable config: git reads only the global files.
  }
  return { configPath, text, selfContained: text == null || !GIT_CONFIG_INDIRECTION.test(text) };
}

function originFromConfig(config: CheckoutGitConfig): string | undefined {
  if (config.text == null || !config.selfContained) return undefined;
  const urls = originUrlLines(config.text);
  // A quoted value, an inline comment or an escape needs git's own decoding.
  return urls.length === 1 && !/["\\;#]/.test(urls[0]!) ? urls[0] : undefined;
}

/** Every `url` value in the config's `[remote "origin"]` sections, in order. */
function originUrlLines(configText: string): string[] {
  const urls: string[] = [];
  let inOrigin = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1]?.trim() ?? "");
      continue;
    }
    const url = inOrigin ? line.match(/^url\s*=\s*(.+)$/i)?.[1]?.trim() : undefined;
    if (url) urls.push(url);
  }
  return urls;
}

type GitConfigInspection = {
  /** Size and time of each config file read, for noticing a change. */
  files: string;
  /** False when git may read a file that is not in `files`. */
  filesTellAll: boolean;
  /** True when global gitconfig files exist with no includes and no `[remote ...]` section. */
  globalHasNoRemote: boolean;
};

function inspectGitConfigsSync(config: CheckoutGitConfig): GitConfigInspection {
  if (hasGitConfigEnvOverrides()) {
    return { files: "", filesTellAll: false, globalHasNoRemote: false };
  }
  const globalFiles = globalGitConfigFiles();
  let filesTellAll = config.selfContained;
  let globalHasNoRemote = true;
  const parts: string[] = [];
  for (const file of [config.configPath, ...globalFiles]) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      if (file !== config.configPath && !isMissingFileError(error)) {
        filesTellAll = false;
        globalHasNoRemote = false;
        continue;
      }
      parts.push("-");
      continue;
    }
    if (file !== config.configPath) {
      if (!stat.isFile()) {
        filesTellAll = false;
        globalHasNoRemote = false;
        continue;
      }
      try {
        const classified = classifyGlobalGitConfigText(fs.readFileSync(file, "utf8"));
        if (classified.indirection) {
          filesTellAll = false;
          globalHasNoRemote = false;
        } else if (classified.hasRemote) {
          globalHasNoRemote = false;
        }
      } catch {
        filesTellAll = false;
        globalHasNoRemote = false;
        continue;
      }
    }
    parts.push(`${stat.size}:${stat.mtimeMs}`);
  }
  if (globalHasNoRemote && process.platform !== "win32" && !isGitConfigNoSystem()) {
    try {
      const systemStat = fs.statSync("/etc/gitconfig");
      if (!systemStat.isFile()) {
        globalHasNoRemote = false;
      } else {
        const classified = classifyGlobalGitConfigText(fs.readFileSync("/etc/gitconfig", "utf8"));
        if (classified.indirection || classified.hasRemote) globalHasNoRemote = false;
      }
    } catch (error) {
      if (!isMissingFileError(error)) globalHasNoRemote = false;
    }
  }
  return {
    files: parts.join("|"),
    filesTellAll,
    globalHasNoRemote,
  };
}

async function inspectGitConfigsAsync(config: CheckoutGitConfig): Promise<GitConfigInspection> {
  if (hasGitConfigEnvOverrides()) {
    return { files: "", filesTellAll: false, globalHasNoRemote: false };
  }
  const globalFiles = globalGitConfigFiles();
  let filesTellAll = config.selfContained;
  let globalHasNoRemote = true;
  const parts: string[] = [];
  for (const file of [config.configPath, ...globalFiles]) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch (error) {
      if (file !== config.configPath && !isMissingFileError(error)) {
        filesTellAll = false;
        globalHasNoRemote = false;
        continue;
      }
      parts.push("-");
      continue;
    }
    if (file !== config.configPath) {
      if (!stat.isFile()) {
        filesTellAll = false;
        globalHasNoRemote = false;
        continue;
      }
      try {
        const classified = classifyGlobalGitConfigText(await fs.promises.readFile(file, "utf8"));
        if (classified.indirection) {
          filesTellAll = false;
          globalHasNoRemote = false;
        } else if (classified.hasRemote) {
          globalHasNoRemote = false;
        }
      } catch {
        filesTellAll = false;
        globalHasNoRemote = false;
        continue;
      }
    }
    parts.push(`${stat.size}:${stat.mtimeMs}`);
  }
  if (globalHasNoRemote && process.platform !== "win32" && !isGitConfigNoSystem()) {
    try {
      const systemStat = await fs.promises.stat("/etc/gitconfig");
      if (!systemStat.isFile()) {
        globalHasNoRemote = false;
      } else {
        const classified = classifyGlobalGitConfigText(await fs.promises.readFile("/etc/gitconfig", "utf8"));
        if (classified.indirection || classified.hasRemote) globalHasNoRemote = false;
      }
    } catch (error) {
      if (!isMissingFileError(error)) globalHasNoRemote = false;
    }
  }
  return {
    files: parts.join("|"),
    filesTellAll,
    globalHasNoRemote,
  };
}

function isConfirmedOriginless(config: CheckoutGitConfig, inspection: GitConfigInspection): boolean {
  if (config.text == null || !config.selfContained || !inspection.globalHasNoRemote) return false;
  // Conservative: if `.git/config` has any `[remote ...]` header (including
  // `[remote.origin]` or `[remote "origin"] # comment` forms that
  // `originUrlLines` does not parse), let `git` interpret it and cache the
  // answer.
  return !GIT_CONFIG_REMOTE_SECTION.test(config.text);
}

/**
 * Whether `git config --get` answered: 0 with the value, 1 for "not set". Any
 * other exit (128: an included file it can't parse or read) or none (a timeout,
 * a git that would not start) says nothing about the origin.
 */
function gitConfigAnswered(exitCode: number | null | undefined): boolean {
  return exitCode === 0 || exitCode === 1;
}

/**
 * The origin URL from the checkout's git config file, or from `git config`
 * when the file alone cannot settle it; null when there is none. The brain's
 * project registration takes this path: starting `git` there blocked its event
 * loop for 50-160 ms per new project.
 *
 * git timing out, not starting or failing on the config is null too, unless
 * `throwOnTransient`: a caller that decides access must not read that as "no
 * origin".
 */
export function readGitOriginUrlFromConfigOrGit(
  projectRoot: string,
  options?: { throwOnTransient?: boolean },
): string | null {
  // No git metadata, no checkout, so no origin (readGitConfigOriginUrl says the
  // same). Starting git there only re-read the global config: a sync spawn on
  // the brain's loop, once a minute per folder.
  const gitDir = resolveGitMetadataDirectory(projectRoot);
  if (!gitDir) return null;
  const config = readCheckoutGitConfig(gitDir);
  const fromFile = originFromConfig(config);
  if (fromFile !== undefined) return fromFile;
  const inspection = inspectGitConfigsSync(config);
  // A self-contained local-only repo with no `[remote ...]` section in global
  // gitconfig cannot produce an origin URL — skip spawning `git`.
  if (isConfirmedOriginless(config, inspection)) return null;
  const unanswered = (error?: Error): null => {
    if (options?.throwOnTransient) throw error ?? new Error("git config gave no answer");
    return null;
  };
  const standing = standingGitOriginAnswer(projectRoot, inspection);
  if (standing) return standing.failed ? unanswered() : standing.url;
  const result = spawnSync("git", ["config", "--get", "remote.origin.url"], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    windowsHide: true,
  });
  // No answer: ask again soon, not on the next call, which would block for
  // another timeout.
  if (result.error || !gitConfigAnswered(result.status)) {
    rememberGitOriginAnswer(projectRoot, inspection, { url: null, failed: true });
    return unanswered(result.error);
  }
  const value = result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : "";
  const url = value || null;
  rememberGitOriginAnswer(projectRoot, inspection, { url, failed: false });
  return url;
}

/**
 * Async equivalent of {@link readGitOriginUrlFromConfigOrGit}: settles simple
 * configs and originless checkouts off the event loop, and falls back to
 * `execFileAuto` (`execFileOffThread` on Windows, `execFile` on POSIX) instead
 * of `spawnSync`.
 */
export async function readGitOriginUrlAsync(
  projectRoot: string,
  options?: { throwOnTransient?: boolean; fresh?: boolean },
): Promise<string | null> {
  try {
    const config = await readCheckoutGitConfigAsync(projectRoot);
    if (!config) return null;
    const fromFile = originFromConfig(config);
    if (fromFile !== undefined) return fromFile;
    const inspection = await inspectGitConfigsAsync(config);
    if (isConfirmedOriginless(config, inspection)) return null;
    const standing = options?.fresh ? null : standingGitOriginAnswer(projectRoot, inspection);
    if (standing && !(standing.failed && options?.throwOnTransient)) return standing.url;
    const result = await execFileAuto("git", ["config", "--get", "remote.origin.url"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeoutMs: 5_000,
    });
    if (result.error || !gitConfigAnswered(result.exitCode)) {
      rememberGitOriginAnswer(projectRoot, inspection, { url: null, failed: true });
      if (options?.throwOnTransient) {
        throw result.error ?? new Error("git config gave no answer");
      }
      return null;
    }
    const value = result.exitCode === 0 ? result.stdout.trim() : "";
    const url = value || null;
    rememberGitOriginAnswer(projectRoot, inspection, { url, failed: false });
    return url;
  } catch (error) {
    if (options?.throwOnTransient) throw error;
    return null;
  }
}

/**
 * Reads `origin` straight out of the repo's git config, as written there,
 * cached by the config file's mtime.
 *
 * Deliberately a plain file read rather than `git remote get-url`: spawning
 * `git` once per recent would not be free. Identity code wants
 * {@link readGitOriginUrl}; this raw form is for code that must see the alias.
 */
export function readGitConfigOriginUrl(projectRoot: string): string | null {
  // Main asks for this on every window-session read (each runtime call from a
  // window resolves its binding through it). An answer checked within the last
  // few seconds stands, so those reads skip the `.git` lookups and the stat.
  const recent = gitOriginCache.get(projectRoot);
  if (recent && Date.now() - recent.checkedAt < GIT_ORIGIN_RECHECK_MS) return recent.url;
  try {
    const gitDir = resolveGitMetadataDirectory(projectRoot);
    if (!gitDir) return null;
    const configPath = path.join(resolveGitConfigDirectory(gitDir), "config");

    let mtimeMs: number;
    try {
      const stat = fs.statSync(configPath);
      // Reading a FIFO here would freeze the whole process.
      if (!stat.isFile()) return null;
      mtimeMs = stat.mtimeMs;
    } catch {
      return null;
    }
    const cached = gitOriginCache.get(projectRoot);
    if (cached && cached.configPath === configPath && cached.mtimeMs === mtimeMs) {
      cached.checkedAt = Date.now();
      return cached.url;
    }

    const url = parseGitOriginUrlFromConfig(fs.readFileSync(configPath, "utf8"));
    if (gitOriginCache.size >= GIT_ORIGIN_CACHE_LIMIT) gitOriginCache.clear();
    gitOriginCache.set(projectRoot, { configPath, mtimeMs, url, checkedAt: Date.now() });
    return url;
  } catch {
    return null;
  }
}

/**
 * The repository's origin for identity: the git config value, with an SSH
 * alias of GitHub (`git@github.com-work:org/repo`) given as its `github.com`
 * form. This is what lets the top bar join a local checkout and a remote
 * checkout of the same repository into one tab, and what keys the account's
 * repo-scoped settings and secrets.
 */
export function readGitOriginUrl(projectRoot: string): string | null {
  return canonicalGitOriginUrl(readGitConfigOriginUrl(projectRoot));
}

/**
 * Whether nobody can say now where a checkout's origin points: its folder or
 * Git config can't be read, or ssh gave no answer for the host an alias names.
 * "No origin" and another host are answers; this is none.
 */
function gitOriginIsUnknown(projectRoot: string, gitOriginUrl: string | null | undefined): boolean {
  if (gitOriginUrl) return resolveCanonicalGitOrigin(gitOriginUrl, { lookup: "cached" }).lookupFailed;
  try {
    if (!fs.statSync(path.join(projectRoot, ".git"), { throwIfNoEntry: false })) {
      return !fs.statSync(projectRoot).isDirectory();
    }
    const gitDir = resolveGitMetadataDirectory(projectRoot);
    const text = gitDir ? readCheckoutGitConfig(gitDir).text : null;
    return text == null || parseGitOriginUrlFromConfig(text) != null;
  } catch {
    return true;
  }
}

/**
 * What a project list may tell other clients about a checkout's repository.
 * Nothing while the origin is unknown: they take null for "not on GitHub" and
 * hide the PRs tab.
 */
export function checkoutRepositoryIdentity(
  projectRoot: string,
  gitOriginUrl: string | null | undefined,
): Partial<SyncMobileProjectRepositoryIdentity> {
  return gitOriginIsUnknown(projectRoot, gitOriginUrl)
    ? {}
    : mobileProjectRepositoryIdentityFromGitOrigin(gitOriginUrl);
}

function remoteRecentSummary(entry: RecentProjectEntry): RecentProjectSummary {
  return {
    rootPath: entry.rootPath,
    displayName: entry.displayName,
    lastOpenedAt: entry.lastOpenedAt,
    // A remote project always "exists" from the desktop's point of view — its
    // reachability is a live connection concern resolved by the renderer
    // against the remote connection snapshot, not a local-disk check.
    exists: true,
    kind: "remote",
    remote: entry.remote,
    ...(entry.remote?.gitOriginUrl
      ? { gitOriginUrl: entry.remote.gitOriginUrl }
      : {}),
    ...(entry.pinned ? { pinned: true } : {}),
  };
}

export function inspectRecentProject(entry: RecentProjectEntry): RecentProjectInspection {
  if (entry.remote) {
    return {
      summary: remoteRecentSummary(entry),
      projectId: null,
      defaultBaseRef: null,
    };
  }
  const exists = fs.existsSync(entry.rootPath);
  const adeProject = exists ? inspectAdeProject(entry.rootPath) : EMPTY_ADE_PROJECT;
  const laneCount = exists ? (adeProject.laneCount ?? readGitLaneCount(entry.rootPath)) : undefined;
  const worktreeOf = exists ? resolveWorktreeParentRef(entry.rootPath) : null;

  return {
    summary: {
      rootPath: entry.rootPath,
      displayName: entry.displayName,
      lastOpenedAt: entry.lastOpenedAt,
      exists,
      ...(worktreeOf ? { worktreeOf } : {}),
      laneCount,
      kind: "local",
      ...(exists ? { gitOriginUrl: readGitOriginUrl(entry.rootPath) } : {}),
      ...(entry.pinned ? { pinned: true } : {}),
    },
    projectId: adeProject.projectId,
    defaultBaseRef: adeProject.defaultBaseRef,
  };
}

export function toShallowRecentProjectSummary(entry: RecentProjectEntry): RecentProjectSummary {
  if (entry.remote) {
    return remoteRecentSummary(entry);
  }
  const exists = fs.existsSync(entry.rootPath);
  const worktreeOf = exists ? resolveWorktreeParentRef(entry.rootPath) : null;
  return {
    rootPath: entry.rootPath,
    displayName: entry.displayName,
    lastOpenedAt: entry.lastOpenedAt,
    exists,
    ...(worktreeOf ? { worktreeOf } : {}),
    kind: "local",
    // The renderer's tab bar joins local and remote checkouts of one repo on
    // this key, and IPC.projectListRecent serves the tab bar from this shallow
    // path — without it every tab would arrive origin-less and nothing would
    // ever merge. The read is mtime-cached, so it stays cheap on the repeated
    // focus/project-change passes the recents cache already absorbs.
    ...(exists ? { gitOriginUrl: readGitOriginUrl(entry.rootPath) } : {}),
    ...(entry.pinned ? { pinned: true } : {}),
  };
}

export function toRecentProjectSummary(entry: RecentProjectEntry): RecentProjectSummary {
  return inspectRecentProject(entry).summary;
}

/**
 * The main checkout of a git worktree whose `.git` file points at
 * `<main>/.git/worktrees/<name>`. Null for a main checkout or anything unreadable.
 * Case-insensitive `"worktrees"` check preserves Windows parity.
 */
export function mainCheckoutOf(cwd: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(cwd, ".git"), "utf8");
  } catch {
    return null; // A main checkout has a `.git` folder, not a file.
  }
  const gitdir = text.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!gitdir) return null;
  const worktrees = path.dirname(path.resolve(cwd, gitdir));
  if (path.basename(worktrees).toLowerCase() !== "worktrees") return null;
  return path.resolve(path.dirname(path.dirname(worktrees)));
}

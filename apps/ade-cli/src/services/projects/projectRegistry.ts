import { canonicalGitOriginUrl, resolveCanonicalGitOrigin } from "../../../../desktop/src/main/services/github/githubSshAlias";
import { normalizeGitRemoteIdentity } from "../../../../desktop/src/shared/crossMachineHandoff";
import { sameRepositoryHere, sameRepositoryOnThisComputer, withMainFoldersHere } from "./accountProjectAliases";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readGitOriginUrl as readGitConfigOriginForIdentity,
  readGitOriginUrlFromConfigOrGit,
  readGitOriginUrlWithoutGit,
  readCheckoutOrigins,
} from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import {
  resolveMachineAdeLayout,
  type MachineAdeLayout,
} from "./machineLayout";
import { accountRepoScopeKey } from "../../../../desktop/src/shared/accountSettingsScope";
import { codedError } from "../../../../desktop/src/shared/codedError";
import { AdeExpectedError, markExpected } from "../../../../desktop/src/shared/expectedError";
import { isFsAccessRefusal } from "../../../../desktop/src/shared/fsAccessRefusal";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import { isWindowsTransientLockError, retryWindowsSyncLock } from "../../../../desktop/src/main/services/shared/layers/layerFileIo";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { findMoveInProgress, readMovedMarker, type MovedMarker } from "./projectMove/moveJournal";
import { statIdentity } from "./fileIdentity";
import { forgetProjectRealpath, isAdeInstallHome, normalizeProjectRootPath, realpathIfExists } from "./projectRoots";
import { readProjectFolderMarks, readProjectFolderStates } from "./projectFolderPresence";
import { assertProjectRootReadable } from "./projectRootAccess";
import { copyProjectHomeFrom, findProjectHome, openProjectHome, openProjectHomeAsync, relocateProjectHome, type OpenProjectHomeOptions } from "./projectHome";
import { pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { ExclusiveFileLockTimeoutError, withExclusiveFileLockSync } from "../../lib/exclusiveFileLock";
import { forwardLogToSentry } from "../../../../desktop/src/shared/sentry/logBridge";
import {
  journalRegistryWrite,
  registryJournalPath,
  reportChangedProjectIds,
  reportDroppedRecords,
  type ChangedProjectId,
  type DroppedProjectRecord,
} from "./projectRegistryJournal";
import { assertDevTestMachineMayOpenProject } from "../sync/devTestMachine";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { ADE_ALPHA_HOME_NAME, ADE_DIR_NAME, currentProjectAdeDir, isRealDirectory, LEGACY_ADE_ALPHA_HOME_NAME, LEGACY_ADE_DIR_NAME, pathKeyAcrossDataFolderMove, resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";

export type ProjectId = string;

export type ProjectCatalogVisibility = "recent" | "system";

export type ProjectRegistrationSource =
  | "desktop"
  | "mobile"
  | "cli-explicit"
  | "runtime-auto"
  | "test";

export type ProjectRegistrationIntent = {
  catalogVisibility: ProjectCatalogVisibility;
  registrationSource: ProjectRegistrationSource;
};

export const SYSTEM_PROJECT_REGISTRATION: ProjectRegistrationIntent = {
  catalogVisibility: "system",
  registrationSource: "runtime-auto",
};

/**
 * The source a registration leaves on a record. An automatic registration
 * (an `ade` command run in the folder) keeps how a project the person opened
 * got its place, as the visibility stays "recent": the account project sync
 * reads it to tell an opened project from a found one. A test mark always
 * wins.
 */
function keptRegistrationSource(existing: ProjectRecord | null, registration: ProjectRegistrationIntent): ProjectRegistrationSource {
  if (registration.registrationSource === "test") return "test";
  if (existing?.catalogVisibility === "recent" && registration.catalogVisibility !== "recent") return existing.registrationSource;
  return registration.registrationSource;
}

export type ProjectRecord = {
  projectId: ProjectId;
  rootPath: string;
  displayName: string;
  addedAt: number;
  lastOpenedAt: number;
  gitOriginUrl: string | null;
  catalogVisibility: ProjectCatalogVisibility;
  registrationSource: ProjectRegistrationSource;
  /**
   * GitHub's numeric id of the repository at `gitOriginUrl`, once a machine
   * credential (or GitHub's public API) could read it. Written by the account
   * project sync (`accountProjectSync.ts`); absent until then. A cache: an
   * older ADE that rewrites this file drops it, and the sync reads it again.
   */
  githubRepoId?: number;
  /**
   * The account project (`ap_…`) this folder is a copy of, and the account it
   * belongs to. `projectId` stays the copy's own id. Shown only while that
   * account is signed in here (`projects.list`).
   */
  accountProjectId?: string;
  accountProjectUserId?: string;
  /**
   * The CTO of this folder's repository lives here, when the computer has more
   * than one folder of it (`botHostRouter.claimCtoFolder`). It moves with the
   * folder, and goes when the folder is pointed at another repository.
   */
  holdsCto?: true;
};

/** What the account project sync writes on one record; null clears a field. */
export type ProjectAccountLink = {
  projectId: ProjectId;
  githubRepoId?: number | null;
  accountProjectId?: string | null;
  accountProjectUserId?: string | null;
  holdsCto?: boolean;
  /**
   * The origin these links were worked out for (the record's origin as
   * `list()` gave it). Saved with them, so a checkout that moved to another
   * repository keeps its new links: `list()` drops links whose saved origin
   * names another repository.
   */
  gitOriginUrl?: string | null;
};

type ProjectAccountFields = Pick<ProjectRecord, "githubRepoId" | "accountProjectId" | "accountProjectUserId" | "holdsCto">;

/** The account fields of a stored record, kept only when they have the right shape. */
function accountLinkFields(record: {
  githubRepoId?: unknown;
  accountProjectId?: unknown;
  accountProjectUserId?: unknown;
  holdsCto?: unknown;
}): ProjectAccountFields {
  const fields: ProjectAccountFields = {};
  if (record.holdsCto === true) fields.holdsCto = true;
  if (typeof record.githubRepoId === "number" && Number.isSafeInteger(record.githubRepoId) && record.githubRepoId > 0) {
    fields.githubRepoId = record.githubRepoId;
  }
  if (
    typeof record.accountProjectId === "string" && /^ap_[0-9a-f]{32}$/.test(record.accountProjectId)
    && typeof record.accountProjectUserId === "string" && record.accountProjectUserId.trim()
  ) {
    fields.accountProjectId = record.accountProjectId;
    fields.accountProjectUserId = record.accountProjectUserId.trim();
  }
  return fields;
}

/** The account fields of `existing`, carried onto a record that is built again. */
function carriedAccountLinks(existing: ProjectRecord | null | undefined): ProjectAccountFields {
  return existing ? accountLinkFields(existing) : {};
}

/** A database file's device and inode, as decimal strings. A move keeps both. */
export type ProjectDatabaseIdentity = { dev: string; ino: string };

type ProjectRegistryFile = {
  version: 2;
  projects: ProjectRecord[];
};

type ProjectRegistryOptions = {
  /** Desktop recents used only while upgrading a legacy v1 registry. */
  legacyRecentProjectRoots?: Iterable<string>;
};

function normalizeRoot(rootPath: string): string {
  return normalizeProjectRootPath(rootPath);
}

function isSamePath(left: string, right: string): boolean {
  return normalizeRoot(left) === normalizeRoot(right);
}

export function isDisallowedProjectRoot(
  rootPath: string,
  homeDir = os.homedir(),
  ownAdeDir?: string,
): boolean {
  const normalized = normalizeRoot(rootPath);
  if (homeDir && isSamePath(normalized, homeDir)) return true;
  if (normalized === path.parse(normalized).root) return true;
  return isAdeInstallHome(normalized, ownAdeDir);
}

export function deriveProjectId(rootPath: string): ProjectId {
  const normalized = normalizeRoot(rootPath);
  // Hashed under the pre-rename folder names, so a project under a moved
  // folder (`~/.ade/personal-chats/...` → `~/.daex/...`, a project inside
  // another one's `.ade`) keeps its id and its data.
  const digest = createHash("sha256")
    .update(pathKeyAcrossDataFolderMove(normalized))
    .digest("hex")
    .slice(0, 24);
  return `project_${digest}`;
}

function readGitOriginUrl(rootPath: string): string | null {
  // The identity form: an SSH alias of GitHub becomes `github.com`.
  return canonicalGitOriginUrl(readGitOriginUrlFromConfigOrGit(rootPath));
}

function ensureProjectAdeDir(rootPath: string): void {
  try {
    fs.mkdirSync(resolveProjectAdeDir(rootPath), { recursive: true });
  } catch (error) {
    if (!isFsAccessRefusal(error)) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    // A folder this account cannot write (owned by another user, read-only
    // media): the machine's setup, not a defect, and the user can fix it.
    throw markExpected(
      new Error(
        `${BRAND.NAME} can't create its data folder in ${rootPath}: this account can't write there (${code}). Give your user write access to the project folder, or open a copy of the project you own.`,
        { cause: error },
      ),
      "environment",
    );
  }
}

/**
 * How long a parsed registry may be reused while `projects.json` is unchanged.
 * Each read normalizes every root (realpath, stat, linked-worktree checks), and
 * hot paths call `get` once per project, so an uncached read is O(projects²)
 * synchronous filesystem work on the brain's event loop. The window bounds how
 * stale a root's normalization can get when the disk under it changes.
 */
const REGISTRY_READ_CACHE_MS = 5_000;

/** Written once `importStrandedSiblingList` has run in a home. */
const SIBLING_IMPORT_MARKER = "sibling-projects-imported.json";

/** The ids of the projects the import left for the next start; null when none ran. A marker of an older build left none. */
function projectsWaitingForSiblingImport(marker: string): string[] | null {
  if (!fs.existsSync(marker)) return null;
  try {
    const { waiting } = JSON.parse(fs.readFileSync(marker, "utf8")) as { waiting?: unknown };
    return Array.isArray(waiting) ? waiting.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** A machine home's name and the other name of the same home (`importStrandedSiblingList`). */
const SIBLING_HOME_NAMES = new Map<string, string>([
  [ADE_DIR_NAME, LEGACY_ADE_DIR_NAME],
  [LEGACY_ADE_DIR_NAME, ADE_DIR_NAME],
  [ADE_ALPHA_HOME_NAME, LEGACY_ADE_ALPHA_HOME_NAME],
  [LEGACY_ADE_ALPHA_HOME_NAME, ADE_ALPHA_HOME_NAME],
]);

function cloneRegistryFile(file: ProjectRegistryFile): ProjectRegistryFile {
  return { version: 2, projects: file.projects.map((project) => ({ ...project })) };
}

function emptyFile(): ProjectRegistryFile {
  return { version: 2, projects: [] };
}

function isProjectRegistrationSource(
  value: unknown,
): value is ProjectRegistrationSource {
  return (
    value === "desktop" ||
    value === "mobile" ||
    value === "cli-explicit" ||
    value === "runtime-auto" ||
    value === "test"
  );
}

function isExistingGitRoot(rootPath: string): boolean {
  try {
    return (
      fs.statSync(rootPath).isDirectory() && fs.existsSync(path.join(rootPath, ".git"))
    );
  } catch {
    return false;
  }
}

function coerceRecord(
  value: unknown,
  registration: ProjectRegistrationIntent,
  ownAdeDir?: string,
  /** Keep the saved folder and id: a look at the folder would hold this process. */
  asSaved = false,
): ProjectRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rootPath =
    typeof record.rootPath !== "string" ? "" : asSaved ? record.rootPath : normalizeRoot(record.rootPath);
  if (!rootPath) return null;
  if (!asSaved && isDisallowedProjectRoot(rootPath, os.homedir(), ownAdeDir)) return null;
  const projectId = asSaved && typeof record.projectId === "string" ? record.projectId : deriveProjectId(rootPath);
  const now = Date.now();
  return {
    projectId,
    rootPath,
    displayName:
      typeof record.displayName === "string" && record.displayName.trim()
        ? record.displayName.trim()
        : path.basename(rootPath),
    addedAt:
      typeof record.addedAt === "number" && Number.isFinite(record.addedAt)
        ? record.addedAt
        : now,
    lastOpenedAt:
      typeof record.lastOpenedAt === "number" &&
      Number.isFinite(record.lastOpenedAt)
        ? record.lastOpenedAt
        : now,
    gitOriginUrl:
      typeof record.gitOriginUrl === "string" && record.gitOriginUrl.trim()
        ? record.gitOriginUrl.trim()
        : null,
    catalogVisibility: registration.catalogVisibility,
    registrationSource: registration.registrationSource,
    ...accountLinkFields(record),
  };
}

/** How long a checkout's config-file origin stands before the file is read again. */
const FILE_ORIGIN_RECHECK_MS = 5_000;
/** How often registration may start git for a checkout whose config file can't settle its origin. */
const GIT_ORIGIN_RECHECK_MS = 10 * 60_000;
const ORIGIN_CACHE_LIMIT = 1_000;
const fileOriginChecks = new Map<string, { at: number; url: string | undefined }>();
const gitOriginCheckedAt = new Map<string, number>();

/**
 * The origin the checkout's own config file settles, in identity form; undefined
 * when only git can answer (an `[include]`, per-worktree config, a quoted value)
 * or the file names none. A file read, kept a few seconds; never a process.
 */
function selfContainedOrigin(rootPath: string): string | undefined {
  const now = Date.now();
  const cached = fileOriginChecks.get(rootPath);
  if (cached && now - cached.at < FILE_ORIGIN_RECHECK_MS) return cached.url;
  // An SSH alias host ssh has not resolved yet waits for no process here: it
  // reads as unsettled (the saved origin stands) while a background lookup
  // answers for the next read.
  return rememberOrigin(rootPath, readGitOriginUrlWithoutGit(rootPath), now);
}

function rememberOrigin(rootPath: string, raw: string | undefined, now: number): string | undefined {
  const canonical = raw ? resolveCanonicalGitOrigin(raw, { lookup: "cached" }) : null;
  const url = canonical && !canonical.lookupFailed ? canonical.url ?? undefined : undefined;
  if (fileOriginChecks.size >= ORIGIN_CACHE_LIMIT) fileOriginChecks.clear();
  fileOriginChecks.set(rootPath, { at: now, url });
  return url;
}

type CheckoutOrigins = Awaited<ReturnType<typeof readCheckoutOrigins>>;
/** How long a project list waits for one checkout's config, for a disk that stopped after its folder answered. */
const ORIGIN_READ_BUDGET_MS = 1_000;
/** One read per checkout at a time: a disk that stopped holds one thread of the pool, not one per list. */
const pendingOriginReads = new Map<string, { startedAt: number; read: Promise<CheckoutOrigins> }>();

/** The checkout's origins off the event loop, or null when its disk did not answer in time. */
function readCheckoutOriginsInTime(rootPath: string): Promise<CheckoutOrigins | null> {
  let pending = pendingOriginReads.get(rootPath);
  if (!pending) {
    const read = readCheckoutOrigins(rootPath).finally(() => pendingOriginReads.delete(rootPath));
    pending = { startedAt: Date.now(), read };
    pendingOriginReads.set(rootPath, pending);
  }
  // One already past its time is not waited out again.
  return withTimeout(pending.read, Math.max(0, pending.startedAt + ORIGIN_READ_BUDGET_MS - Date.now()));
}

/**
 * The origin to save when a checkout registers: the config file's when it
 * settles it, else git's (which reads includes and per-worktree config), else
 * the one already saved. git blocks the brain's loop, so it runs at most once
 * per checkout every few minutes when an origin is already saved.
 */
function currentOriginForSave(rootPath: string, saved: string | null): string | null {
  const fromFile = selfContainedOrigin(rootPath);
  if (fromFile) return fromFile;
  const now = Date.now();
  const lastGitRead = gitOriginCheckedAt.get(rootPath);
  // No fresh answer: null, so the write keeps whatever the file holds when it
  // takes the lock. Returning the origin read before the lock could put back
  // an older one another registration had just replaced.
  if (saved && lastGitRead != null && now - lastGitRead < GIT_ORIGIN_RECHECK_MS) return null;
  if (gitOriginCheckedAt.size >= ORIGIN_CACHE_LIMIT) gitOriginCheckedAt.clear();
  gitOriginCheckedAt.set(rootPath, now);
  return readGitOriginUrl(rootPath);
}

/**
 * Whether a record's account links (account project, GitHub repository id)
 * still name the repository at `nextOrigin`. Its origin changed to another
 * address of the same repository (a rename, which keeps GitHub's id) when
 * the signed-in account's list joins the two addresses; to another
 * repository otherwise, and the links go: account sync links the record
 * again from its new origin.
 */
function accountLinksStillApply(record: ProjectRecord, nextOrigin: string | null): boolean {
  const before = normalizeGitRemoteIdentity(record.gitOriginUrl);
  const after = normalizeGitRemoteIdentity(nextOrigin);
  if (!before || !after || before === after) return true;
  return sameRepositoryOnThisComputer(before, after, record.accountProjectUserId ?? null);
}

/** The record's account links when they still apply to `nextOrigin`, else none. */
function accountLinksFor(record: ProjectRecord | null | undefined, nextOrigin: string | null): ProjectAccountFields {
  return record && accountLinksStillApply(record, nextOrigin) ? carriedAccountLinks(record) : {};
}

/**
 * A record with its origin in identity form, as current as a read without git
 * can make it. Every other machine learns the repository from this list, and an
 * origin changes after it was saved: a repository renamed on GitHub (arul28/ADE
 * became arul28/DAEX) gets its new address in the config.
 *
 * - The config file settles the origin alone: that one, as it is now.
 * - Only git can settle it (includes, per-worktree config): the saved origin,
 *   which registration keeps current through git (`currentOriginForSave`). A
 *   file read that skips what git would read could name another repository.
 * - Nothing saved: the config file's origin, as before.
 *
 * `readFolder: false` (a folder the brain refuses to open) reads no file.
 */
function withCanonicalOrigin(record: ProjectRecord, options: { readFolder?: boolean } = {}): ProjectRecord {
  const readFolder = options.readFolder !== false;
  const saved = record.gitOriginUrl ? canonicalGitOriginUrl(record.gitOriginUrl) : null;
  const gitOriginUrl = (readFolder ? selfContainedOrigin(record.rootPath) : undefined)
    ?? saved
    ?? (readFolder ? readGitConfigOriginForIdentity(record.rootPath) : null);
  return withResolvedOrigin(record, gitOriginUrl);
}

function withResolvedOrigin(record: ProjectRecord, gitOriginUrl: string | null): ProjectRecord {
  if (gitOriginUrl === record.gitOriginUrl) return record;
  // Another repository now (not a rename): its old account links would send
  // work meant for the old repository here, so they are left out.
  if (accountLinksStillApply(record, gitOriginUrl)) return { ...record, gitOriginUrl };
  const { githubRepoId: _repoId, accountProjectId: _projectId, accountProjectUserId: _userId, holdsCto: _holdsCto, ...unlinked } = record;
  return { ...unlinked, gitOriginUrl };
}

let machineProjectReader: (() => ProjectRecord[]) | null = null;

/**
 * The brain's own registry list for machine-wide readers that only need each
 * project's id, root and name (the usage list's chat titles): it skips the
 * folders of refused projects and leaves those projects out.
 */
export function setMachineProjectReader(read: (() => ProjectRecord[]) | null): void {
  machineProjectReader = read;
}

/**
 * The projects this computer lists, for such a reader: the brain's list when
 * it set one, else a registry that reads no project folder at all.
 */
export function listMachineProjectsForReaders(layout: MachineAdeLayout): ProjectRecord[] {
  if (machineProjectReader) return machineProjectReader();
  const registry = new ProjectRegistry(layout);
  registry.setFolderReadSkip(() => true);
  return registry.list();
}

export class ProjectRegistry {
  private readonly layout: MachineAdeLayout;
  private readonly legacyRecentProjectRoots: Set<string>;
  /** `raw` is the file's text, normalized again without another read while `identity` holds. */
  private readCache: { identity: string; at: number; raw: string | null; file: ProjectRegistryFile } | null = null;
  /** Memoized per-project database `(dev, ino)` so repeated touches avoid sync reads/writes (`ADE-BRAIN-B2`). */
  private readonly databaseIdentityCache = new Map<ProjectId, ProjectDatabaseIdentity>();
  /** Monotonic per-project counter bumped in `forgetDatabaseIdentity` so background writes cannot resurrect deleted identity files. */
  private readonly databaseIdentityGeneration = new Map<ProjectId, number>();
  /** Projects whose folder `list()` must not read (refused as too slow to open). */
  private folderReadSkip: (projectId: ProjectId, rootPath: string) => boolean = () => false;

  constructor(
    layout: MachineAdeLayout = resolveMachineAdeLayout(),
    options: ProjectRegistryOptions = {},
  ) {
    this.layout = layout;
    this.legacyRecentProjectRoots = new Set(
      [...(options.legacyRecentProjectRoots ?? [])]
        .map((rootPath) => {
          try {
            return normalizeRoot(rootPath);
          } catch {
            return "";
          }
        })
        .filter(Boolean),
    );
  }

  get path(): string {
    return this.layout.projectsPath;
  }

  list(options?: { skipOrigins?: boolean }): ProjectRecord[] {
    if (options?.skipOrigins) return this.read().projects;
    // Each record reads its origin from the project's git config (mtime-cached);
    // a refused project's folder is not read, and keeps its saved origin.
    return this.read().projects.map((record) => this.withCurrentOrigin(record));
  }

  private withCurrentOrigin(record: ProjectRecord): ProjectRecord {
    return withCanonicalOrigin(record, { readFolder: !this.folderReadSkip(record.projectId, record.rootPath) });
  }

  /**
   * Name the projects whose folder `list()` must not read: the brain's open
   * refusals (`projectOpenStrikes.ts`), since `list()` runs on its thread.
   */
  setFolderReadSkip(skip: (projectId: ProjectId, rootPath: string) => boolean): void {
    this.folderReadSkip = skip;
  }

  /**
   * Same precedence and account-link check as list(), for a project list a
   * client waits for. Each folder is asked whether it is there first, off the
   * event loop and in bounded time (`readProjectFolderStates`), and only one
   * that is has its git config read. Any other (deleted, on a drive that is
   * away, on a mount that does not answer) keeps its saved origin.
   */
  async listForRpc(): Promise<ProjectRecord[]> {
    const records = (await this.readAskingFolders()).projects;
    const states = await readProjectFolderStates(records);
    const now = Date.now();
    return Promise.all(records.map(async (record, index) => {
      const { rootPath } = record;
      if (states[index] !== "present" || this.folderReadSkip(record.projectId, rootPath)) {
        return withCanonicalOrigin(record, { readFolder: false });
      }
      const saved = record.gitOriginUrl ? canonicalGitOriginUrl(record.gitOriginUrl) : null;
      const cached = fileOriginChecks.get(rootPath);
      const known = cached && now - cached.at < FILE_ORIGIN_RECHECK_MS ? cached.url ?? saved : null;
      if (known) return withResolvedOrigin(record, known);
      const origins = await readCheckoutOriginsInTime(rootPath);
      if (!origins) return withResolvedOrigin(record, saved);
      const url = rememberOrigin(rootPath, origins.simple, now) ?? saved ?? canonicalGitOriginUrl(origins.raw ?? null);
      return withResolvedOrigin(record, url);
    }));
  }

  listRecent(): ProjectRecord[] {
    return this.list().filter(
      (record) => record.catalogVisibility === "recent",
    );
  }

  // One record's lookup reads only that project's git config, not every project's.
  get(projectId: ProjectId): ProjectRecord | null {
    const record = this.read().projects.find((candidate) => candidate.projectId === projectId);
    return record ? this.withCurrentOrigin(record) : null;
  }

  findByRootPath(rootPath: string): ProjectRecord | null {
    const normalized = normalizeRoot(rootPath);
    const record = this.read().projects.find((candidate) => candidate.rootPath === normalized);
    return record ? this.withCurrentOrigin(record) : null;
  }

  /**
   * Once per home: the projects in the list under this home's other name
   * (`~/.ade` beside `~/.daex`, or the Alpha pair) that this list lacks, when
   * both are real folders. A move that failed (Windows: a file open inside)
   * left the person's list in one while a build since read and wrote the
   * other. Records come over whole (name, account links, CTO) with their
   * database records, and no project folder is touched, so one whose data is
   * gone opens to the missing-data screen, not an empty project. A marker in
   * this home makes it once: a project removed afterwards stays removed. It
   * names the projects whose settings could not be copied: they wait, out of
   * the list, for the next start. The other list is only read. Returns how
   * many projects came over.
   */
  importStrandedSiblingList(): number {
    const sibling = SIBLING_HOME_NAMES.get(path.basename(this.layout.adeDir).toLowerCase());
    if (!sibling) return 0;
    const siblingDir = path.join(path.dirname(this.layout.adeDir), sibling);
    if (!isRealDirectory(this.layout.adeDir) || !isRealDirectory(siblingDir)) return 0;
    const marker = path.join(this.layout.adeDir, SIBLING_IMPORT_MARKER);
    const waiting = projectsWaitingForSiblingImport(marker);
    if (waiting?.length === 0) return 0;
    let parsed: { version?: unknown; projects?: unknown };
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(siblingDir, "projects.json"), "utf8")) as typeof parsed;
    } catch (error) {
      // No list there is the usual case; an unreadable one is worth knowing about.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        forwardLogToSentry("warn", "project_registry.sibling_list_unreadable", { code: (error as NodeJS.ErrnoException).code ?? null, error });
      }
      return 0;
    }
    const candidates = (Array.isArray(parsed?.projects) ? parsed.projects : []).flatMap((value) => {
      const stored = value && typeof value === "object" ? value as Record<string, unknown> : null;
      const record = coerceRecord(value, {
        catalogVisibility: stored?.catalogVisibility === "recent" || parsed.version === 1 ? "recent" : "system",
        registrationSource: isProjectRegistrationSource(stored?.registrationSource) ? stored.registrationSource : "runtime-auto",
      }, this.layout.adeDir);
      return record && (!waiting || waiting.includes(record.projectId)) ? [record] : [];
    });
    // The settings first: once a project is in the list, it opens without them.
    const listed = new Set(this.read().projects.flatMap((known) => [known.rootPath, known.projectId]));
    const failed: string[] = [];
    const ready = candidates.filter((record) => {
      if (listed.has(record.rootPath) || listed.has(record.projectId)) return false;
      try {
        copyProjectHomeFrom(siblingDir, record.rootPath, this.layout.adeDir);
        return true;
      } catch (error) {
        failed.push(record.projectId);
        forwardLogToSentry("warn", "project_registry.sibling_settings_not_copied", { code: (error as NodeJS.ErrnoException).code ?? null, error });
        return false;
      }
    });
    const imported = this.mutate("import_sibling_list", { from: siblingDir, candidates: candidates.length }, (file) => {
      const fresh = ready.filter((record) =>
        !file.projects.some((known) => known.rootPath === record.rootPath || known.projectId === record.projectId));
      return { file: fresh.length > 0 ? { ...file, projects: [...file.projects, ...fresh] } : null, result: fresh };
    });
    for (const record of imported) {
      try {
        fs.mkdirSync(path.dirname(this.databaseIdentityPath(record.projectId)), { recursive: true });
        fs.copyFileSync(
          path.join(siblingDir, "project-data", `${record.projectId}.json`),
          this.databaseIdentityPath(record.projectId),
          fs.constants.COPYFILE_EXCL,
        );
      } catch {
        // No database record there (never opened), or this home has its own.
      }
    }
    writeFileAtomic(marker, `${JSON.stringify({ from: siblingDir, importedAt: new Date().toISOString(), projects: imported.length, waiting: failed })}\n`);
    return imported.length;
  }

  /** A project that `importStrandedSiblingList` left out because its settings could not be copied, now added by hand: they come first, or this throws. */
  private copyWaitingSettings(projectId: ProjectId, rootPath: string): void {
    const waiting = projectsWaitingForSiblingImport(path.join(this.layout.adeDir, SIBLING_IMPORT_MARKER));
    const sibling = SIBLING_HOME_NAMES.get(path.basename(this.layout.adeDir).toLowerCase());
    if (!sibling || !waiting?.includes(projectId)) return;
    copyProjectHomeFrom(path.join(path.dirname(this.layout.adeDir), sibling), rootPath, this.layout.adeDir);
  }

  /**
   * The record registered at exactly `rootPath`, compared the way the OS
   * compares paths. Unlike `findByRootPath` it does not fold a lane worktree
   * into its project: a peer naming a root means that root.
   */
  findAtRootPath(rootPath: string): ProjectRecord | null {
    return this.findAtRootPaths([rootPath]).get(rootPath) ?? null;
  }

  /** Whether folders are there, and worktrees, off the event loop and in bounded time (`readProjectFolderMarks`), for the desktop. */
  readFolderMarks(records: readonly { rootPath: string }[]): ReturnType<typeof readProjectFolderMarks> {
    return readProjectFolderMarks(records);
  }

  /** `findAtRootPath` for several roots, from one read of the list. */
  findAtRootPaths(rootPaths: readonly string[]): Map<string, ProjectRecord | null> {
    const records = this.list();
    const found = new Map<string, ProjectRecord | null>();
    for (const rootPath of rootPaths) {
      // The registered root as given first: `realpath` reads the folder, which on
      // a hung or slow mount blocks this thread.
      const given = path.resolve(rootPath);
      const exact = records.find((record) => pathsEqual(record.rootPath, given));
      if (exact) {
        found.set(rootPath, exact);
        continue;
      }
      // Registered roots are real paths (`normalizeRoot`); a peer's may go
      // through a symlink (`/tmp` → `/private/tmp`).
      const resolved = realpathIfExists(given);
      found.set(rootPath, records.find((record) => pathsEqual(record.rootPath, resolved)) ?? null);
    }
    return found;
  }

  /** `hadBefore`: this computer had the project already, and only this list did not name it (`machineStateMigration.ts`). */
  add(
    rootPath: string,
    registration: ProjectRegistrationIntent = SYSTEM_PROJECT_REGISTRATION,
    { hadBefore = false }: { hadBefore?: boolean } = {},
  ): ProjectRecord {
    const normalized = normalizeRoot(rootPath);
    if (isDisallowedProjectRoot(normalized, os.homedir(), this.layout.adeDir)) {
      throw new AdeExpectedError(
        `Refusing to register the user home directory or filesystem root as a ${BRAND.NAME} project. Choose a project folder.`,
        "user",
      );
    }
    assertDevTestMachineMayOpenProject(normalized, this.layout.adeDir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(normalized);
    } catch (error) {
      // A recent project whose folder was moved or deleted since.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") {
        throw new AdeExpectedError(`Project root is not a directory: ${normalized}`, "user");
      }
      if (code === "ENOENT") {
        throw new AdeExpectedError(`Project folder not found: ${normalized}. It may have been moved or deleted.`, "user");
      }
      throw error;
    }
    if (!stat.isDirectory()) {
      throw new AdeExpectedError(`Project root is not a directory: ${normalized}`, "user");
    }

    assertProjectNotMovedAway(normalized);
    const projectId = deriveProjectId(normalized);
    const matches = (record: ProjectRecord) =>
      record.projectId === projectId || record.rootPath === normalized;
    // Checked before `.ade` is created below, which would hide missing data.
    const known = this.read().projects.find(matches) ?? null;
    this.assertProjectDataAvailable(known);
    ensureProjectAdeDir(normalized);
    // Before the record: a project with a record and no folder in DAEX's home
    // is one an older DAEX had, and the host that opens it brings its settings
    // over (`projectHome.ts`). A new project has none to bring.
    if (!known && !hadBefore) {
      this.copyWaitingSettings(projectId, normalized);
      openProjectHome(normalized, { known: false, machineDir: this.layout.adeDir });
    }
    this.recordDatabaseIfPresent(projectId, normalized);
    // Outside the lock: it can start git, which can take seconds. The folder's
    // origin replaces the saved one, so the file follows a changed origin.
    const gitOriginUrl = currentOriginForSave(normalized, known?.gitOriginUrl ?? null);
    return withCanonicalOrigin(this.mutate("add", { projectId, rootPath: normalized }, (file) => {
      const now = Date.now();
      const existingIndex = file.projects.findIndex(matches);
      const existing = existingIndex >= 0 ? file.projects[existingIndex] : null;
      const next: ProjectRecord = {
        projectId,
        rootPath: normalized,
        displayName: existing?.displayName ?? path.basename(normalized),
        addedAt: existing?.addedAt ?? now,
        lastOpenedAt: now,
        gitOriginUrl: gitOriginUrl ?? existing?.gitOriginUrl ?? null,
        catalogVisibility:
          existing?.catalogVisibility === "recent" ||
          registration.catalogVisibility === "recent"
            ? "recent"
            : "system",
        registrationSource: keptRegistrationSource(existing, registration),
        ...accountLinksFor(existing, gitOriginUrl ?? existing?.gitOriginUrl ?? null),
      };
      if (existingIndex >= 0) {
        file.projects[existingIndex] = next;
      } else {
        file.projects.push(next);
      }
      return { file, result: next };
    }));
  }

  setCatalogVisibilityByRootPath(
    rootPath: string,
    catalogVisibility: ProjectCatalogVisibility,
    registrationSource: ProjectRegistrationSource,
  ): ProjectRecord | null {
    const normalized = normalizeRoot(rootPath);
    const current = this.read().projects.find((record) => record.rootPath === normalized);
    if (!current) return null;
    if (
      current.catalogVisibility === catalogVisibility &&
      current.registrationSource === registrationSource
    ) {
      return withCanonicalOrigin(current);
    }
    const updated = this.mutate("set_visibility", { rootPath: normalized, catalogVisibility }, (file) => {
      const index = file.projects.findIndex((record) => record.rootPath === normalized);
      if (index < 0) return { file: null, result: null };
      const next: ProjectRecord = {
        ...file.projects[index]!,
        catalogVisibility,
        registrationSource,
      };
      file.projects[index] = next;
      return { file, result: next };
    });
    return updated ? withCanonicalOrigin(updated) : null;
  }

  /** Read the origin of `rootPath` again at the next list: DAEX just changed it. */
  invalidateOriginCache(rootPath: string): void {
    fileOriginChecks.delete(rootPath);
    gitOriginCheckedAt.delete(rootPath);
  }

  /**
   * Write the account project sync's findings on many records in one locked
   * write. A record that is gone (removed or moved since the sync read the
   * list) is skipped. Writes nothing when nothing changes. Returns how many
   * records changed.
   */
  setAccountLinks(links: ProjectAccountLink[]): number {
    if (links.length === 0) return 0;
    const current = new Map(this.read().projects.map((record) => [record.projectId, record]));
    const differs = (record: ProjectRecord | undefined, link: ProjectAccountLink) => record !== undefined && (
      (link.githubRepoId !== undefined && (record.githubRepoId ?? null) !== link.githubRepoId)
      || (link.accountProjectId !== undefined && (record.accountProjectId ?? null) !== link.accountProjectId)
      || (link.accountProjectUserId !== undefined && (record.accountProjectUserId ?? null) !== link.accountProjectUserId)
      || (link.holdsCto !== undefined && (record.holdsCto === true) !== link.holdsCto)
      || (link.gitOriginUrl != null && record.gitOriginUrl !== link.gitOriginUrl)
    );
    if (!links.some((link) => differs(current.get(link.projectId), link))) return 0;
    return this.mutate("set_account_links", { count: links.length }, (file) => {
      let changed = 0;
      for (const link of links) {
        const index = file.projects.findIndex((record) => record.projectId === link.projectId);
        const record = index >= 0 ? file.projects[index] : undefined;
        if (!record || !differs(record, link)) continue;
        // Links worked out for an origin this checkout no longer has (a
        // registration saved a newer one after the sync read the list) are
        // skipped, not written over it: the next sync links it from the
        // origin it has now.
        if (link.gitOriginUrl != null) {
          // A folder the brain refuses to open (a hung drive) is not read here either.
          const now = normalizeGitRemoteIdentity(withCanonicalOrigin(record, { readFolder: !this.folderReadSkip(record.projectId, record.rootPath) }).gitOriginUrl);
          if (now && now !== normalizeGitRemoteIdentity(link.gitOriginUrl)) continue;
        }
        const next: ProjectRecord = { ...record };
        if (link.githubRepoId !== undefined) {
          if (link.githubRepoId === null) delete next.githubRepoId;
          else next.githubRepoId = link.githubRepoId;
        }
        if (link.accountProjectId !== undefined) {
          if (link.accountProjectId === null) delete next.accountProjectId;
          else next.accountProjectId = link.accountProjectId;
        }
        if (link.accountProjectUserId !== undefined) {
          if (link.accountProjectUserId === null) delete next.accountProjectUserId;
          else next.accountProjectUserId = link.accountProjectUserId;
        }
        if (link.holdsCto !== undefined) {
          if (link.holdsCto) next.holdsCto = true;
          else delete next.holdsCto;
        }
        if (link.gitOriginUrl != null) next.gitOriginUrl = link.gitOriginUrl;
        file.projects[index] = { ...next, ...accountLinkFields(next) };
        changed += 1;
      }
      return { file: changed > 0 ? file : null, result: changed };
    });
  }

  /**
   * The name ADE shows for a project, chosen by a person. The folder, the
   * project id and its lanes stay as they are. Null when the project is not
   * registered. `displayName` must already be normalized (trimmed, bounded).
   */
  setDisplayName(projectId: ProjectId, displayName: string): ProjectRecord | null {
    const updated = this.mutate("set_display_name", { projectId }, (file) => {
      const index = file.projects.findIndex((record) => record.projectId === projectId);
      if (index < 0) return { file: null, result: null };
      const current = file.projects[index]!;
      if (current.displayName === displayName) return { file: null, result: current };
      const next: ProjectRecord = { ...current, displayName };
      file.projects[index] = next;
      return { file, result: next };
    });
    return updated ? withCanonicalOrigin(updated) : null;
  }

  remove(projectId: ProjectId): boolean {
    const removed = this.mutate("remove", { projectId }, (file) => {
      const projects = file.projects.filter((record) => record.projectId !== projectId);
      if (projects.length === file.projects.length) return { file: null, result: false };
      return { file: { ...file, projects }, result: true };
    });
    if (!removed) return false;
    this.forgetDatabaseIdentity(projectId);
    try {
      // An alias a listed id had was ignored; now it would lead to a folder
      // the project only resolved to for a moment.
      this.updateAliases((aliases) => aliases[projectId] !== undefined && delete aliases[projectId]);
    } catch (error) {
      forwardLogToSentry("warn", "project_registry.alias_write_failed", { code: (error as NodeJS.ErrnoException).code ?? null, error });
    }
    return true;
  }

  private touchRecord(projectId: ProjectId): ProjectRecord {
    return this.mutate("touch", { projectId }, (file) => {
      const index = file.projects.findIndex((record) => record.projectId === projectId);
      if (index < 0) throw new Error(`Unknown projectId: ${projectId}`);
      const touched: ProjectRecord = { ...file.projects[index]!, lastOpenedAt: Date.now() };
      file.projects[index] = touched;
      return { file, result: touched };
    });
  }

  touch(
    projectId: ProjectId,
    options: { recordDatabase?: "sync" | "background" | "skip" } = {},
  ): ProjectRecord {
    const next = this.touchRecord(projectId);
    const mode = options.recordDatabase ?? "sync";
    if (mode === "sync") {
      this.recordDatabaseIfPresent(projectId, next.rootPath);
    } else if (mode === "background") {
      this.scheduleRecordDatabaseIfPresent(projectId, next.rootPath);
    }
    return withCanonicalOrigin(next);
  }

  /**
   * Async counterpart to {@link touch} for the brain event loop: records the
   * database identity off the main loop so slow cloud volumes never stall the
   * brain on `statSync`/`writeFileSync` (`ADE-BRAIN-B2`).
   */
  async touchAsync(projectId: ProjectId): Promise<ProjectRecord> {
    const next = this.touchRecord(projectId);
    await this.recordDatabaseIfPresentAsync(projectId, next.rootPath);
    return withCanonicalOrigin(next);
  }

  /**
   * Fire-and-forget async recording of the database identity off the event loop
   * (`ADE-BRAIN-B2`), for hot paths that must not block on cloud volume I/O.
   */
  scheduleRecordDatabaseIdentity(projectId: ProjectId): void {
    const record = this.get(projectId);
    if (record) this.scheduleRecordDatabaseIfPresent(projectId, record.rootPath);
  }

  private scheduleRecordDatabaseIfPresent(projectId: ProjectId, rootPath: string): void {
    void this.recordDatabaseIfPresentAsync(projectId, rootPath).catch(() => undefined);
  }

  /**
   * The identity (device and inode) of the database this machine opened for
   * the project; its presence means the project had data here. One file per
   * project beside the registry, not a field in projects.json: an older ADE
   * that rewrites projects.json drops fields it doesn't know, and with it the
   * protection against silently creating a replacement.
   */
  private databaseIdentityPath(projectId: ProjectId): string {
    return path.join(this.layout.adeDir, "project-data", `${projectId}.json`);
  }

  private parseAndCacheDatabaseIdentity(projectId: ProjectId, raw: string): ProjectDatabaseIdentity | null {
    const parsed = JSON.parse(raw) as { dev?: unknown; ino?: unknown };
    if (typeof parsed.dev === "string" && typeof parsed.ino === "string") {
      const identity = { dev: parsed.dev, ino: parsed.ino };
      this.databaseIdentityCache.set(projectId, identity);
      return identity;
    }
    return null;
  }

  /**
   * Records the database file's identity. Moving a folder to the Trash keeps
   * it, so recovery can tell this project's trashed `.ade` from any other —
   * even before the database has a project row.
   */
  private recordDatabaseIfPresent(projectId: ProjectId, rootPath: string): void {
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(path.join(resolveProjectAdeDir(rootPath), "ade.db"), { bigint: true });
    } catch {
      return;
    }
    const identity: ProjectDatabaseIdentity = { dev: stat.dev.toString(), ino: stat.ino.toString() };
    const identityPath = this.databaseIdentityPath(projectId);
    const cached = this.databaseIdentityCache.get(projectId);
    if (cached?.dev === identity.dev && cached.ino === identity.ino && fs.existsSync(identityPath)) {
      return;
    }
    const known = this.readDatabaseIdentity(projectId);
    if (known?.dev === identity.dev && known.ino === identity.ino) {
      this.databaseIdentityCache.set(projectId, identity);
      return;
    }
    fs.mkdirSync(path.dirname(identityPath), { recursive: true });
    fs.writeFileSync(identityPath, JSON.stringify(identity));
    this.databaseIdentityCache.set(projectId, identity);
  }

  /** Async counterpart to {@link recordDatabaseIfPresent} off the event loop (`ADE-BRAIN-B2`). */
  private async recordDatabaseIfPresentAsync(projectId: ProjectId, rootPath: string): Promise<void> {
    const genAtStart = this.databaseIdentityGeneration.get(projectId) ?? 0;
    const isStale = (): boolean => (this.databaseIdentityGeneration.get(projectId) ?? 0) !== genAtStart;
    let stat: fs.BigIntStats;
    try {
      stat = await fs.promises.stat(path.join(resolveProjectAdeDir(rootPath), "ade.db"), { bigint: true });
    } catch {
      return;
    }
    if (isStale()) return;
    const identity: ProjectDatabaseIdentity = { dev: stat.dev.toString(), ino: stat.ino.toString() };
    const identityPath = this.databaseIdentityPath(projectId);
    const cached = this.databaseIdentityCache.get(projectId);
    if (cached?.dev === identity.dev && cached.ino === identity.ino) {
      try {
        await fs.promises.access(identityPath);
        return;
      } catch {
        // Another instance/process removed the identity file (`forgetLocalProjectDatabaseIdentity`).
        this.databaseIdentityCache.delete(projectId);
      }
    }
    if (isStale()) return;
    const known = await this.readDatabaseIdentityAsync(projectId);
    if (isStale()) return;
    if (known?.dev === identity.dev && known.ino === identity.ino) {
      this.databaseIdentityCache.set(projectId, identity);
      return;
    }
    await fs.promises.mkdir(path.dirname(identityPath), { recursive: true });
    if (isStale()) return;
    const tmpPath = `${identityPath}.${process.pid}.${genAtStart}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    let published = false;
    try {
      await fs.promises.writeFile(tmpPath, JSON.stringify(identity));
      if (isStale()) return;
      // Publish atomically in the same synchronous turn as `isStale()` so
      // `forgetDatabaseIdentity` cannot interleave and have a stale async write
      // recreate the deleted identity file.
      fs.renameSync(tmpPath, identityPath);
      published = true;
      this.databaseIdentityCache.set(projectId, identity);
    } finally {
      if (!published) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
      }
    }
  }

  /** The device and inode of the database this machine last opened for the project. */
  readDatabaseIdentity(projectId: ProjectId): ProjectDatabaseIdentity | null {
    try {
      return this.parseAndCacheDatabaseIdentity(
        projectId,
        fs.readFileSync(this.databaseIdentityPath(projectId), "utf8"),
      );
    } catch {
      return null;
    }
  }

  private async readDatabaseIdentityAsync(projectId: ProjectId): Promise<ProjectDatabaseIdentity | null> {
    const genAtStart = this.databaseIdentityGeneration.get(projectId) ?? 0;
    try {
      const raw = await fs.promises.readFile(this.databaseIdentityPath(projectId), "utf8");
      if ((this.databaseIdentityGeneration.get(projectId) ?? 0) !== genAtStart) return null;
      return this.parseAndCacheDatabaseIdentity(projectId, raw);
    } catch {
      return null;
    }
  }

  /**
   * Forget that the database existed, so the next open creates a new one.
   * Only for an explicit "start fresh" or removing the project from ADE.
   */
  forgetDatabaseIdentity(projectId: ProjectId): void {
    this.databaseIdentityGeneration.set(projectId, (this.databaseIdentityGeneration.get(projectId) ?? 0) + 1);
    this.databaseIdentityCache.delete(projectId);
    fs.rmSync(this.databaseIdentityPath(projectId), { force: true });
  }

  /**
   * A project moved to a new folder. Its id is a hash of its path, so the
   * record is re-keyed; the old id is kept as an alias (in its own file, for
   * the same reason as the identity files) so links made before the move
   * still find the project. The database identity moves with it.
   *
   * The alias is stored first: when it can't be, the list keeps the old folder
   * and the caller can try again. A caller that never does passes
   * `listAnyway`: the list is changed all the same, then the error is thrown.
   */
  relocate(oldRoots: string[], newRoot: string, options: { listAnyway?: boolean } = {}): ProjectRecord {
    // The old folder is gone by now, so it can't be resolved to its real
    // path: match every spelling the caller knew (`/tmp` and `/private/tmp`).
    for (const root of oldRoots) forgetProjectRealpath(root);
    forgetProjectRealpath(newRoot);
    const oldCandidates = oldRoots.map((root) => path.resolve(root));
    const newNormalized = normalizeRoot(newRoot);
    const newId = deriveProjectId(newNormalized);
    const oldCandidateIds = oldCandidates.map((root) => deriveProjectId(root));
    const isOld = (record: ProjectRecord) =>
      oldCandidates.some((root) => pathsEqual(root, record.rootPath)) || oldCandidateIds.includes(record.projectId);
    // Outside the lock: it can start git, which can take seconds. The new
    // folder's origin first, as in `add`.
    const knownOrigin = currentOriginForSave(newNormalized, this.read().projects.find(isOld)?.gitOriginUrl ?? null);
    let aliasError: unknown = null;
    const { next, oldId } = this.mutate("relocate", { projectId: newId, rootPath: newNormalized }, (file) => {
      const index = file.projects.findIndex(isOld);
      const existing = index >= 0 ? file.projects[index]! : null;
      const relocated: ProjectRecord = {
        projectId: newId,
        rootPath: newNormalized,
        // A name that was just the folder's follows the folder (a rename);
        // a name the person chose stays.
        displayName: existing && !pathsEqual(existing.displayName, path.basename(existing.rootPath))
          ? existing.displayName
          : path.basename(newNormalized),
        addedAt: existing?.addedAt ?? Date.now(),
        lastOpenedAt: Date.now(),
        gitOriginUrl: knownOrigin ?? existing?.gitOriginUrl ?? null,
        catalogVisibility: existing?.catalogVisibility ?? "recent",
        registrationSource: existing?.registrationSource ?? "desktop",
        // Same repository, same account project: only the copy id changes.
        ...accountLinksFor(existing, knownOrigin ?? existing?.gitOriginUrl ?? null),
      };
      const projects = file.projects.filter(
        (record, i) => i !== index && record.projectId !== newId,
      );
      projects.splice(index >= 0 ? Math.min(index, projects.length) : projects.length, 0, relocated);
      const oldId = existing?.projectId ?? oldCandidateIds[0]!;
      try {
        this.updateAliases((aliases) => {
          for (const [from, to] of Object.entries(aliases)) {
            if (to === oldId) aliases[from] = newId;
          }
          aliases[oldId] = newId;
          delete aliases[newId];
          return true;
        });
      } catch (error) {
        if (!options.listAnyway) throw error;
        aliasError = error;
      }
      return { file: { ...file, projects }, result: { next: relocated, oldId } };
    });
    this.forgetDatabaseIdentity(oldId);
    this.recordDatabaseIfPresent(newId, newNormalized);
    try {
      relocateProjectHome(oldCandidates, newNormalized, this.layout.adeDir);
    } catch (error) {
      // The key in the project brings a copy of its settings at the next open.
      forwardLogToSentry("warn", "project_home.relocate_failed", { code: (error as NodeJS.ErrnoException).code ?? null, error });
    }
    if (aliasError) throw aliasError;
    return withCanonicalOrigin(next);
  }

  /**
   * The current id of a project that was moved, given an id it had before.
   * Null for an id a listed project has now, whatever an alias says: a folder
   * that resolved elsewhere for a moment (a mapped drive, a link) leaves one.
   * An id that changed more than once is followed to the first listed project,
   * so an alias to an id that came back still leads there.
   */
  resolveMovedProjectId(projectId: ProjectId): ProjectId | null {
    const listedIds = new Set(this.read().projects.map((project) => project.projectId));
    if (listedIds.has(projectId)) return null;
    const aliases = this.readAliases();
    const seen = new Set([projectId]);
    for (let current = aliases[projectId]; current !== undefined && !seen.has(current); current = aliases[current]) {
      if (listedIds.has(current) || aliases[current] === undefined) return current;
      seen.add(current);
    }
    return null;
  }

  /** The project with this id, or, for an id it had before a move, under its current id. */
  getFollowingMoves(projectId: ProjectId): ProjectRecord | null {
    const record = this.get(projectId);
    if (record) return record;
    const moved = this.resolveMovedProjectId(projectId);
    return moved ? this.get(moved) : null;
  }

  /**
   * The one registered project whose origin is the repository `ref` names
   * (`github.com/owner/repo`, the account's key for a project). A window that
   * knows a project only from the account, such as a saved ADE Cloud chat,
   * sends that key before it learns this machine's own id. Null when no
   * project or more than one project matches: never a guess between two
   * checkouts of one repository.
   */
  resolveRepositoryProjectId(ref: ProjectId): ProjectId | null {
    const matches = this.repositoryCheckouts(ref);
    return matches?.length === 1 ? matches[0]!.projectId : null;
  }

  /**
   * The registered checkouts of the repository `ref` names, or null when
   * `ref` is not a repository key (or is also a project id here). A renamed
   * repository answers to all its addresses, and when one of its folders is
   * this computer's main one, that folder is the answer.
   */
  repositoryCheckouts(ref: ProjectId): ProjectRecord[] | null {
    const repoKey = accountRepoScopeKey(ref);
    if (!repoKey) return null;
    const records = this.list();
    if (records.some((record) => record.projectId === ref)) return null;
    const checkouts = records.filter((record) => sameRepositoryHere(accountRepoScopeKey(record.gitOriginUrl), repoKey));
    const main = withMainFoldersHere(checkouts).find((record) => record.isMain);
    return main ? checkouts.filter((record) => record.projectId === main.projectId) : checkouts;
  }

  /**
   * Change `project-aliases.json` under the list's lock. A move and a read
   * that finds a changed id can both rewrite it, and without the lock one
   * erases the other's alias. `change` returns whether it changed anything.
   * Throws, and writes nothing, when the aliases there cannot be read. It
   * waits longer for a held file than a read does: nothing repeats a move.
   */
  private updateAliases(change: (aliases: Record<ProjectId, ProjectId>) => boolean, readWaitsMs?: readonly number[]): void {
    this.withRegistryLock("aliases", () => {
      const aliases = this.readAliasesStrict(readWaitsMs);
      if (!change(aliases)) return;
      fs.mkdirSync(path.dirname(this.aliasesPath()), { recursive: true });
      writeFileAtomic(this.aliasesPath(), `${JSON.stringify(aliases, null, 2)}\n`);
    });
  }

  private aliasesPath(): string {
    return path.join(this.layout.adeDir, "project-aliases.json");
  }

  private readAliases(): Record<ProjectId, ProjectId> {
    try {
      return this.readAliasesStrict(ALIASES_READ_RETRY_WAITS_MS);
    } catch {
      return {};
    }
  }

  /** Throws when the file is there and cannot be read (another program holds it); no file, or a damaged one, holds no aliases. */
  private readAliasesStrict(waitsMs?: readonly number[]): Record<ProjectId, ProjectId> {
    let raw: string;
    try {
      raw = retryWindowsSyncLock(() => fs.readFileSync(this.aliasesPath(), "utf8"), { waitsMs });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    } catch {
      return {};
    }
  }

  /** Called after a successful open; a no-op until the database file exists. */
  recordDatabaseIdentity(projectId: ProjectId): void {
    const record = this.get(projectId);
    if (record) this.recordDatabaseIfPresent(projectId, record.rootPath);
  }

  /** Async counterpart to {@link recordDatabaseIdentity} off the brain event loop (`ADE-BRAIN-B2`). */
  async recordDatabaseIdentityAsync(projectId: ProjectId): Promise<void> {
    const record = this.get(projectId);
    if (record) await this.recordDatabaseIfPresentAsync(projectId, record.rootPath);
  }

  /**
   * Whether a registered project's ADE data is gone: its whole `.ade` folder
   * (registering a project creates one, so even a record from before identity
   * files existed had it), or a database this machine recorded opening. A
   * project folder that is itself gone counts too: opening it would recreate
   * the folder with empty data.
   */
  isProjectDataMissing(record: ProjectRecord | null): boolean {
    if (!record) return false;
    const adeDir = currentProjectAdeDir(record.rootPath);
    return !fs.existsSync(adeDir)
      || (fs.existsSync(this.databaseIdentityPath(record.projectId)) && !fs.existsSync(path.join(adeDir, "ade.db")));
  }

  /**
   * Why a project whose data is missing cannot open, in the words every surface
   * uses: its folder is gone, or only its `.ade` data is. `commandHints` adds
   * the command-line way to start fresh, for a person at a terminal.
   */
  projectDataMissingMessage(record: ProjectRecord, options: { commandHints: boolean }): string {
    const adeDir = currentProjectAdeDir(record.rootPath);
    if (!fs.existsSync(record.rootPath)) {
      return `The project folder ${record.rootPath} isn't there. Plug its drive in or move it back; ${BRAND.NAME} has not created a replacement.`;
    }
    const restore = `${BRAND.NAME}'s data for this project is missing from ${adeDir}. Open the project in the ${BRAND.NAME} app to restore it or start fresh`;
    return options.commandHints
      ? `${restore}, or put the data folder back from the Trash. To start fresh from the command line instead, run \`daex projects remove ${record.projectId}\` and then \`daex projects add ${JSON.stringify(record.rootPath)}\`. ${BRAND.NAME} has not created a replacement.`
      : `${restore}.`;
  }

  /** Check before creating directories or opening SQLite on any local entry point. */
  assertProjectDataAvailable(record: ProjectRecord | null): void {
    if (!record || !this.isProjectDataMissing(record)) return;
    // The person's own folder or `.ade` went missing (deleted, moved, a drive
    // unplugged): the message says how to restore it, and the open flow shows
    // the restore screen. An answer, not an ADE fault, wherever it is logged.
    throw markExpected(
      codedError(this.projectDataMissingMessage(record, { commandHints: true }), "project_data_missing"),
      "environment",
    );
  }

  /**
   * `read()` for a caller that can wait. When it would look at each folder on
   * the event loop, the folders are asked first whether they answer: again,
   * since an answer kept from before can be older than the disk's failure.
   */
  private async readAskingFolders(): Promise<ProjectRegistryFile> {
    let saved: unknown;
    try {
      // On this thread, as `read()`: a pool whose threads all wait on hung folders would never get to it.
      const identity = statIdentity(fs.statSync(this.layout.projectsPath));
      const current = this.currentRead(identity);
      if (current) return current;
      const raw = this.readCache?.identity === identity ? this.readCache.raw : null;
      saved = (JSON.parse(raw ?? fs.readFileSync(this.layout.projectsPath, "utf8")) as { projects?: unknown } | null)?.projects;
    } catch {
      return this.read(); // It reports a file it can't use.
    }
    if (Array.isArray(saved)) {
      const folders = saved.filter((record): record is { rootPath: string } => typeof record?.rootPath === "string");
      await readProjectFolderStates(folders, { fresh: true });
    }
    return this.read();
  }

  /** The last read while it still stands for the unchanged file: no folder is looked at. */
  private currentRead(identity: string): ProjectRegistryFile | null {
    const cached = this.readCache;
    return cached?.identity === identity && Date.now() - cached.at < REGISTRY_READ_CACHE_MS ? cloneRegistryFile(cached.file) : null;
  }

  private read(): ProjectRegistryFile {
    // Other processes (CLI, a second brain) rewrite this file by rename, so the
    // inode changes on every write; size and mtime cover in-place edits.
    let identity: string;
    try {
      const stat = fs.statSync(this.layout.projectsPath);
      identity = statIdentity(stat);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.readCache = null;
        return emptyFile();
      }
      throw error;
    }
    const current = this.currentRead(identity);
    if (current) return current;
    const now = Date.now();
    const cached = this.readCache?.identity === identity ? this.readCache : null;
    // An unchanged file holds the same text, so only the roots are normalized
    // again. Reading it again on the event loop held a Windows brain 2.7 s
    // while its disk stalled (2026-11-04).
    const read = this.readUncached(cached?.raw ?? undefined);
    this.readCache = { identity, at: now, raw: read.raw, file: cloneRegistryFile(read.file) };
    return read.file;
  }

  /** `raw` is null after a legacy upgrade (the file was rewritten, so its text is not the one parsed) or a missing file. */
  private readUncached(raw?: string): { raw: string | null; file: ProjectRegistryFile } {
    const read = this.readFromDisk(raw);
    this.noteReadFindings(read);
    if (read.isLegacy) return { raw: null, file: this.mutate("migrate_v1", {}, (fresh) => ({ file: fresh, result: fresh })) };
    return { raw: read.raw, file: read.file };
  }

  /**
   * Parse `projects.json`. A record's id is not trusted from the file: it is
   * the hash of the folder as this machine resolves it now. `changedIds`
   * lists records whose stored id differs from that, and `dropped` the ones
   * this read could not keep; `noteReadFindings` reports both. Only a folder
   * that must not be read now (`folderReadSkip`) stays as saved.
   */
  private readFromDisk(knownRaw?: string): {
    /** Null when the file was missing. */
    raw: string | null;
    file: ProjectRegistryFile;
    isLegacy: boolean;
    changedIds: ChangedProjectId[];
    dropped: DroppedProjectRecord[];
  } {
    const changedIds: ChangedProjectId[] = [];
    const dropped: DroppedProjectRecord[] = [];
    let raw: string;
    if (knownRaw !== undefined) {
      raw = knownRaw;
    } else {
      try {
        raw = fs.readFileSync(this.layout.projectsPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { raw: null, file: emptyFile(), isLegacy: false, changedIds, dropped };
        throw error;
      }
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { raw, file: emptyFile(), isLegacy: false, changedIds, dropped };
    }
    const rawFile = parsed as { version?: unknown; projects?: unknown };
    const isLegacy = rawFile.version === 1;
    if (!isLegacy && rawFile.version !== 2) {
      throw new Error(
        `Unsupported project registry version: ${String(rawFile.version)}`,
      );
    }
    const records = Array.isArray(rawFile.projects) ? rawFile.projects : [];
    const projects: ProjectRecord[] = [];
    for (const value of records) {
      const stored = value && typeof value === "object" ? value as Record<string, unknown> : null;
      const storedId = typeof stored?.projectId === "string" ? stored.projectId : null;
      const storedRoot = typeof stored?.rootPath === "string" ? stored.rootPath : null;
      const record = coerceRecord(value, isLegacy
        ? this.legacyRegistration(storedRoot)
        : {
            catalogVisibility: stored?.catalogVisibility === "recent" ? "recent" : "system",
            registrationSource: isProjectRegistrationSource(stored?.registrationSource)
              ? stored.registrationSource
              : "runtime-auto",
          }, this.layout.adeDir, !isLegacy && storedId !== null && storedRoot !== null && this.folderReadSkip(storedId, storedRoot));
      if (!record) {
        dropped.push({ storedId, storedRoot, reason: storedRoot ? "disallowed_or_unresolvable_root" : "no_root" });
        continue;
      }
      if (storedId && storedId !== record.projectId) {
        changedIds.push({ storedId, projectId: record.projectId, storedRoot: storedRoot ?? "", rootPath: record.rootPath });
      }
      projects.push(record);
    }
    const seen = new Set<string>();
    const file: ProjectRegistryFile = {
      version: 2,
      projects: projects.filter((project) => {
        if (!seen.has(project.rootPath)) {
          seen.add(project.rootPath);
          return true;
        }
        dropped.push({ storedId: project.projectId, storedRoot: project.rootPath, reason: "duplicate_root" });
        return false;
      }),
    };
    return { raw, file, isLegacy, changedIds, dropped };
  }

  /** How a v1 record is classified while upgrading it: recent when the desktop listed it or it is a git checkout. */
  private legacyRegistration(storedRoot: string | null): ProjectRegistrationIntent {
    const legacyRoot = storedRoot ? normalizeRoot(storedRoot) : "";
    const matchesDesktopRecents = legacyRoot.length > 0 && this.legacyRecentProjectRoots.has(legacyRoot);
    return {
      catalogVisibility: matchesDesktopRecents || isExistingGitRoot(legacyRoot) ? "recent" : "system",
      registrationSource: matchesDesktopRecents ? "desktop" : "runtime-auto",
    };
  }

  /**
   * Report what a read found, and keep a changed id working: the stored id
   * becomes an alias of the new one, so the brain still finds the project by
   * the id every window and phone holds. Each finding is reported once per
   * process (`projectRegistryJournal.ts`), and a changed id only once its
   * alias is stored, so the report says whether the old id still works.
   * Returns the changes whose alias could not be stored, for a write that follows.
   */
  private noteReadFindings(read: { file: ProjectRegistryFile; changedIds: ChangedProjectId[]; dropped: DroppedProjectRecord[] }): readonly ChangedProjectId[] {
    if (read.dropped.length > 0) reportDroppedRecords(read.dropped, this.layout.projectsPath);
    if (read.changedIds.length === 0) return [];
    const failures = new Map<ChangedProjectId, string>();
    // Decided before anything is written: an id a listed project has now is
    // that project's, and one that two folders were stored under names neither.
    // Carrying such an id would send its holders to the wrong project.
    const listedIds = new Set(read.file.projects.map((project) => project.projectId));
    const carried = read.changedIds.filter((change) => {
      if (listedIds.has(change.storedId)) failures.set(change, "old_id_names_another_project");
      else if (read.changedIds.some((other) => other.storedId === change.storedId && other.projectId !== change.projectId)) {
        failures.set(change, "old_id_names_two_projects");
      }
      return !failures.has(change);
    });
    for (const change of carried) {
      try {
        fs.copyFileSync(this.databaseIdentityPath(change.storedId), this.databaseIdentityPath(change.projectId), fs.constants.COPYFILE_EXCL);
      } catch (error) {
        // ENOENT: the project had no database here yet. EEXIST: the new id
        // already has its own. Anything else leaves the new id without the
        // record that keeps a lost database from being replaced by an empty one.
        const code = (error as NodeJS.ErrnoException).code ?? "unknown";
        if (code !== "ENOENT" && code !== "EEXIST") failures.set(change, `database_record_not_copied:${code}`);
      }
    }
    const isAliased = (aliases: Record<ProjectId, ProjectId>, change: ChangedProjectId) =>
      aliases[change.storedId] === change.projectId && aliases[change.projectId] === undefined;
    // Until the next write stores the new ids, every read finds the same
    // changes; skip the lock when the aliases already say so.
    let settled: readonly ChangedProjectId[] = read.changedIds;
    let unsaved: readonly ChangedProjectId[] = [];
    const aliases = this.readAliases();
    if (!carried.every((change) => isAliased(aliases, change))) {
      try {
        this.aliasChangedIds(carried);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? null;
        forwardLogToSentry("warn", "project_registry.alias_write_failed", { code, error });
        unsaved = carried;
        // Another program has the file for a moment: the next read finds the
        // same changes and stores them, so there is no outcome to report yet.
        if (code === "EBUSY" || isWindowsTransientLockError(error)) {
          settled = read.changedIds.filter((change) => !carried.includes(change));
        } else for (const change of carried) failures.set(change, `alias_write_failed:${code ?? "unknown"}`);
      }
    }
    reportChangedProjectIds(
      settled.map((change) => ({ ...change, failure: failures.get(change) ?? null })),
      this.layout.projectsPath,
    );
    return unsaved;
  }

  /**
   * Older aliases that lead to a changed id stay as they are, and
   * `resolveMovedProjectId` follows them. Rewriting them here would lose them
   * when the folder resolves to its stored id again.
   */
  private aliasChangedIds(changedIds: readonly ChangedProjectId[]): void {
    this.updateAliases((aliases) => {
      // The list was read without the lock. A stored id that has left it since
      // was carried by the write that replaced it, perhaps by a move further on.
      const list = fs.readFileSync(this.layout.projectsPath, "utf8");
      let changed = false;
      for (const change of changedIds) {
        if (!list.includes(JSON.stringify(change.storedId))) continue;
        // The same edge rule `relocate` keeps: the new id never has an alias
        // of its own, so a folder that flips back and forth cannot make a cycle.
        if (aliases[change.storedId] !== change.projectId) {
          aliases[change.storedId] = change.projectId;
          changed = true;
        }
        if (aliases[change.projectId] !== undefined) {
          delete aliases[change.projectId];
          changed = true;
        }
      }
      return changed;
    }, ALIASES_READ_RETRY_WAITS_MS);
  }

  private journalPath(): string {
    return registryJournalPath(this.layout.projectsPath);
  }

  /**
   * Run `task` holding `projects.json.lock`. The desktop app, the brain, the
   * `ade` CLI and a project move all write the list, and each write is a
   * read, a change and a rename: without the lock, two writers that overlap
   * each keep their own copy, and the second rename erases what the first one
   * added. Re-entrant in this process (a write that finds a changed id
   * updates the aliases under the same lock).
   */
  private withRegistryLock<T>(op: string, task: (lockWaitMs: number | null) => T): T {
    const lockPath = `${this.layout.projectsPath}.lock`;
    if (heldRegistryLocks.has(lockPath)) return task(0);
    const startedAt = Date.now();
    try {
      return withExclusiveFileLockSync(lockPath, () => {
        heldRegistryLocks.add(lockPath);
        try {
          return task(Date.now() - startedAt);
        } finally {
          heldRegistryLocks.delete(lockPath);
        }
      }, { waitMs: REGISTRY_LOCK_WAIT_MS, label: `the ${BRAND.NAME} project list` });
    } catch (error) {
      if (!(error instanceof ExclusiveFileLockTimeoutError)) throw error;
      // A holder that never lets go must not stop ADE from opening projects:
      // write without the lock, as every ADE before this one did, and say so.
      forwardLogToSentry("warn", "project_registry.lock_timeout", { op, lockPath, waitedMs: Date.now() - startedAt });
      return task(null);
    }
  }

  /**
   * Every change to `projects.json` goes through here: under the lock, a
   * fresh read (never the cache), the change, the write, and a journal line.
   * Keep slow work (git) out of `change`; the lock is held while it runs.
   */
  private mutate<T>(
    op: string,
    detail: Record<string, unknown>,
    change: (file: ProjectRegistryFile) => { file: ProjectRegistryFile | null; result: T },
  ): T {
    return this.withRegistryLock(op, (lockWaitMs) => {
      const read = this.readFromDisk();
      const unsaved = this.noteReadFindings(read);
      const { file, result } = change(cloneRegistryFile(read.file));
      if (file) {
        // The stored id is all that is left to make a missing alias from, so
        // it stays in the list until a later read has stored the alias.
        const storedIds = new Map(unsaved.map((entry) => [entry.projectId, entry.storedId]));
        this.write({
          ...file,
          projects: file.projects.map((record) => ({ ...record, projectId: storedIds.get(record.projectId) ?? record.projectId })),
        });
        try {
          journalRegistryWrite({ journalPath: this.journalPath(), op, detail, before: read.file.projects, after: file.projects, lockWaitMs });
        } catch {
          // The journal is diagnostics; the write it records already happened.
        }
      }
      return result;
    });
  }

  private write(file: ProjectRegistryFile): void {
    this.readCache = null;
    fs.mkdirSync(this.layout.adeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(this.layout.projectsPath), {
      recursive: true,
      mode: 0o700,
    });
    const payload = `${JSON.stringify({ version: 2, projects: file.projects }, null, 2)}\n`;
    // `writeFileAtomic` also gets past Windows refusing a rename over a file
    // another process has open (EPERM, EBUSY), which a plain rename does not.
    writeFileAtomic(this.layout.projectsPath, payload, { mode: 0o600 });
  }

  /** The files a report about the project list attaches (`projectRegistryDiagnosticAttachment`). */
  diagnosticPaths(): { projectsPath: string; aliasesPath: string } {
    return { projectsPath: this.layout.projectsPath, aliasesPath: this.aliasesPath() };
  }
}

const REGISTRY_LOCK_WAIT_MS = 2_000;
/** At most about 40 ms: this runs on the brain's event loop. */
const ALIASES_READ_RETRY_WAITS_MS = [0, 2, 5, 10, 20] as const;
const heldRegistryLocks = new Set<string>();

/**
 * This project's folder in DAEX's home (`projectHome.ts`), found, made or
 * brought over. Every host calls it before it reads a setting. Throws while
 * the project's data is missing (a disk that is not connected).
 */
export function openLocalProjectHome(projectRoot: string, logger: OpenProjectHomeOptions["logger"]): string {
  const root = normalizeRoot(projectRoot);
  return openProjectHome(root, { known: assertLocalProjectDataAvailable(root) !== null, logger });
}

export async function openLocalProjectHomeAsync(projectRoot: string, logger: OpenProjectHomeOptions["logger"]): Promise<string> {
  const root = normalizeRoot(projectRoot);
  return await openProjectHomeAsync(root, { known: assertLocalProjectDataAvailable(root) !== null, logger });
}

/**
 * Brings the settings of the projects over that no host opened yet, so their
 * names and icons show, and a backup of DAEX's home holds them. One project
 * at a time, each only when its folder answers. Never throws.
 */
export async function openProjectHomesInBackground(
  registry: ProjectRegistry,
  options: { refused: (record: ProjectRecord) => boolean; logger: NonNullable<OpenProjectHomeOptions["logger"]> },
): Promise<void> {
  // Without the Git addresses: they are in the project folders, and one of those may not answer.
  for (const record of registry.list({ skipOrigins: true })) {
    try {
      if (options.refused(record)) continue;
      const [state] = await readProjectFolderStates([record]);
      if (state !== "present" || findProjectHome(record.rootPath)) continue;
      await assertProjectRootReadable(record.rootPath);
      await openLocalProjectHomeAsync(record.rootPath, options.logger);
    } catch (error) {
      options.logger.warn("project_home.background_open_failed", { root: record.rootPath, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** Returns the project's record, or null when this computer's list has none. */
export function assertLocalProjectDataAvailable(projectRoot: string): ProjectRecord | null {
  assertProjectNotMovedAway(projectRoot);
  assertProjectNotBeingMoved(projectRoot);
  const registry = new ProjectRegistry();
  const record = registry.findByRootPath(projectRoot);
  registry.assertProjectDataAvailable(record);
  return record;
}

/**
 * While a move copies a project, nothing may open it: a write after the copy
 * would be lost. The move's journal (`<ADE_HOME>/project-moves/`) names the
 * project and the process running the move.
 */
export function assertProjectNotBeingMoved(projectRoot: string): void {
  // A move whose process is gone is settled by the next ADE start instead.
  if (!findMoveInProgress(path.resolve(projectRoot))) return;
  throw codedError("This project is being moved. It opens again when the move finishes.", "project_moving");
}

/**
 * A project's old folder is kept after a move until the person deletes it.
 * Opening it would register a second copy of the project and let agents work
 * in the stale one, so every open refuses it and names the new location.
 */
export function assertProjectNotMovedAway(projectRoot: string): void {
  // Any folder inside the old copy counts too: its lanes live there, and a
  // lane folder opened on its own would otherwise slip past.
  let marker: MovedMarker | null = null;
  for (let dir = path.resolve(projectRoot); !marker; dir = path.dirname(dir)) {
    marker = readMovedMarker(dir);
    if (path.dirname(dir) === dir) break;
  }
  if (!marker) return;
  const { movedTo } = marker;
  throw codedError(
    movedTo
      ? `This is the old copy of a project that moved to ${movedTo}. Open it there. ${BRAND.NAME} keeps this copy only until you delete it.`
      : "This is the old copy of a project that was moved. Open the project at its new location.",
    "project_moved",
  );
}

export function isLocalProjectDataMissing(projectRoot: string): boolean {
  const registry = new ProjectRegistry();
  return registry.isProjectDataMissing(registry.findByRootPath(projectRoot));
}

export function readLocalProjectDatabaseIdentity(projectRoot: string): ProjectDatabaseIdentity | null {
  return new ProjectRegistry().readDatabaseIdentity(deriveProjectId(normalizeRoot(projectRoot)));
}

/** Let the next open of this project create new ADE data. */
export function forgetLocalProjectDatabaseIdentity(projectRoot: string): void {
  new ProjectRegistry().forgetDatabaseIdentity(deriveProjectId(normalizeRoot(projectRoot)));
}

/**
 * Remember that this machine opened the project's database, so a later open
 * that finds it missing asks for restoration. Desktop opens it in-process and
 * its brain mirror is best-effort, so it records this itself.
 */
export function recordLocalProjectDatabaseIdentity(
  projectRoot: string,
  logger?: { warn: (event: string, data: Record<string, unknown>) => void },
): void {
  try {
    const registry = new ProjectRegistry();
    const record = registry.findByRootPath(projectRoot);
    if (record) registry.recordDatabaseIdentity(record.projectId);
  } catch (error) {
    logger?.warn("project.database_identity_record_failed", {
      projectRoot,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

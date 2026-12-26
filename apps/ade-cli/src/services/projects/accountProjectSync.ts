import { watchAccountProjects } from "../../../../desktop/src/shared/accountProjectChanges";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ACCOUNT_PROJECT_LIST_MAX_BYTES,
  ACCOUNT_PROJECT_PATHS,
  accountProjectStableId,
  daexRepoIdentityFromOrigin,
  githubRepoIdentityFromOrigin,
  githubRepoKey,
  type AccountProjectCopiesRequest,
  type AccountProjectCopiesResponse,
  type AccountProjectCopyInput,
  type AccountProjectListResponse,
  type AccountProjectView,
  type GithubRepoIdentity,
} from "../../../../desktop/src/shared/accountProject";
import { daexSlugFromRemote } from "../../../../desktop/src/shared/codeHost";
import { ACCOUNT_PROJECT_MAX_COPIES_PER_MACHINE } from "../../../../account-directory/src/accountProjects/contract";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { isInsideTempFolder } from "../../../../desktop/src/main/services/shared/pathCompare";
import type { ProjectAccountLink, ProjectRecord, ProjectRegistry } from "./projectRegistry";
import type { readProjectFolderMarks } from "./projectFolderPresence";
import type { GithubRepoLookup, GithubRepoLookupResult } from "./githubRepoLookup";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { isLinkedWorktree } from "../../../../desktop/src/shared/linkedWorktree";
import { ADE_DIR_NAMES } from "../../../../desktop/src/shared/adeDirNames";

/**
 * The machine side of the account's project list.
 *
 * It runs after each heartbeat the account directory accepted (the brain's
 * machine publisher calls `afterHeartbeat`), so it adds no timer and no
 * repeated request of its own:
 *
 * 1. The heartbeat answer carries the list's cursor. When it differs from the
 *    one held here, read what changed (`GET /account/projects?since=`).
 * 2. Build this machine's copies from the registry: projects the person
 *    opened, with a GitHub origin, not a test registration, not gone, not a
 *    Git worktree of another checkout (wherever it is), and not inside a
 *    folder a tool owns (`.git`, `node_modules`, `.ade/worktrees`,
 *    `.claude/worktrees`, the OS temp folders). A project opened on purpose
 *    (desktop, phone, `ade` with a path) counts anywhere else, a hidden
 *    folder such as `~/.config/nvim` too; any other one only in a real folder
 *    (not a temp, scratch or hidden one).
 * 3. Ask GitHub for the repository id of a few copies whose answer is due.
 * 4. When the copies, or what the account knows about them, changed since the
 *    last publish, send them all in one `PUT /account/projects/copies`, and
 *    write the links (account project id, repository id) on the registry.
 *
 * The first publish for an account is the first fill: projects opened in the
 * last 90 days ask to be added (`add: "auto"`), except those in a temp,
 * scratch or hidden folder (no junk on the account). After it, a copy is recorded
 * only when its project is already on the account; a person adds a project
 * explicitly. A dev test machine never adds.
 *
 * Account rules: it works only while signed in, and only for the account the
 * heartbeat's token belongs to. A different account resets what is held here
 * (the list, the fill mark, the publish digest), so the old account's list is
 * never shown or published under the new one. Nothing local is deleted; the
 * repository ids found stay, since they are facts about GitHub.
 *
 * Old servers: a heartbeat answer with no cursor means the directory has no
 * project list, and this does nothing.
 */

const STATE_FILE = "account-projects.json";
// Bumped 1 -> 2 for one-time cursor reset when adopting `?hosted=1` (DAEX-hosted + local projects).
const STATE_VERSION = 2;
const FIRST_FILL_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const LOOKUP_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const LOOKUP_NOT_FOUND_RETRY_MS = 24 * 60 * 60 * 1000;
const LOOKUP_UNSUPPORTED_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const LOOKUP_BACKOFF_BASE_MS = 60 * 1000;
const LOOKUP_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const LOOKUPS_PER_RUN = 10;
const LOOKUPS_PER_FIRST_FILL = 25;
const LOOKUP_CONCURRENCY = 3;
/**
 * How recent a found answer must be for an address that is not its account
 * project's current one (a renamed repository's old name). GitHub can give
 * that name to a new repository at any time, so an old answer proves
 * nothing; project secrets join such an address only within this window.
 */
export const ACCOUNT_PROJECT_FRESH_PROOF_MS = 24 * 60 * 60 * 1000;
/** How often an old address whose proof went stale is asked again while GitHub gives no found answer. */
const FRESH_PROOF_RETRY_MS = 60 * 60 * 1000;
const PUBLISH_BACKOFF_BASE_MS = 60 * 1000;
const PUBLISH_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const PULL_BACKOFF_BASE_MS = 60 * 1000;
const PULL_BACKOFF_MAX_MS = 30 * 60 * 1000;
/** Even with no visible change, look at the folders again this often (a deleted folder). */
const FULL_RECHECK_MS = 30 * 60 * 1000;
/** How long a run waits for the disk to say which folders are there. A new folder it does not hear of is not published. */
const FOLDER_READ_BUDGET_MS = 1_000;
/** When a new folder that could not be read is looked at again. */
const UNREAD_FOLDER_RECHECK_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Path segments that mark a scratch folder. */
const SCRATCH_SEGMENT = /^(tmp|temp|scratch)$/i;
/** Folders a tool owns, by name. */
const TOOL_SEGMENTS = new Set([".git", "node_modules"]);
/** Folders whose `worktrees` folder a tool owns (ADE's and Claude's lane worktrees). */
const TOOL_WORKTREE_PARENTS = new Set([...ADE_DIR_NAMES, ".claude"]);
/** How a project gets into the registry when a person opens or adds it on purpose. */
const EXPLICIT_SOURCES = new Set<ProjectRecord["registrationSource"]>(["desktop", "mobile", "cli-explicit"]);

type RepoLookupEntry = {
  status: "found" | "not_found" | "unavailable" | "unsupported";
  repoId?: number;
  owner?: string;
  name?: string;
  defaultBranch?: string | null;
  checkedAt: number;
  /** When GitHub last gave a found answer. A not-found or failed lookup never moves it (`checkedAt` does). */
  foundAt?: number;
  failures: number;
  nextAt: number;
};

export type AccountProjectSyncState = {
  version: typeof STATE_VERSION;
  /** The account everything below belongs to, except `repoLookups`. */
  userId: string | null;
  cursor: number | null;
  /** Set when migrating a v1 state file so the next sync performs one full `?hosted=1` pull while keeping cached projects readable offline. */
  hostedBackfillNeeded?: boolean;
  projects: Record<string, AccountProjectView>;
  firstFill: { at: number; machineKey: string } | null;
  /** Each account's first fill on this machine, kept across account switches so a fill never runs twice for one account. */
  fills: Record<string, { at: number; machineKey: string }>;
  published: { digest: string; machineKey: string; at: number } | null;
  publishFailures: { count: number; nextAt: number } | null;
  /** Checkout ids chosen as the main copy; kept until the folder goes, so the main does not flip. */
  mainCheckouts: string[];
  /** By the origin's alias key. Machine facts about GitHub: kept across accounts. */
  repoLookups: Record<string, RepoLookupEntry>;
};

export type AccountProjectHeartbeat = {
  baseUrl: string;
  accessToken: string;
  machineKey: string;
  accountOwnerId: string | null;
  accountProjectsCursor: number | null;
};

type Logger = {
  info?: (event: string, data?: Record<string, unknown>) => void;
  warn?: (event: string, data?: Record<string, unknown>) => void;
};

export type AccountProjectSyncOptions = {
  adeDir: string;
  registry: Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">
    & Partial<Pick<ProjectRegistry, "invalidateOriginCache">>;
  /** The account signed in on this machine now, or null. */
  getAccountUserId: () => string | null;
  lookupRepo: GithubRepoLookup;
  readFolderMarks: typeof readProjectFolderMarks;
  isDevTestMachine: () => boolean;
  fetchImpl?: typeof fetch;
  watchChanges?: boolean;
  now?: () => number;
  logger?: Logger;
  /**
   * The account's project list changed and the new list is in the state file:
   * the clients of this brain read it again (a copy added on another computer
   * joins an open tab without a window focus). Runs after the write.
   */
  onListChanged?: () => void;
  /**
   * A checkout here moved from its DAEX address to GitHub (the project was
   * published on another computer). A cloud computer reads the account's
   * GitHub sign-in then: it needed none before.
   */
  onOriginMigrated?: () => void;
};

export type AccountProjectSync = {
  /** Fire and forget; at most one run at a time, a heartbeat during a run runs once after it. */
  afterHeartbeat: (event: AccountProjectHeartbeat) => void;
  /** Resolves when the current run (and a queued one) finished. For shutdown and checks. */
  idle: () => Promise<void>;
  /**
   * For a brain that stops publishing (it lost the sync-host lease, or it
   * shuts down): drop a queued run, send nothing more, write nothing more.
   */
  stop: () => void;
  /**
   * Makes one folder of this machine the main copy of its repository: the
   * folder new lanes use ("Use for new lanes"). It runs between two runs,
   * never during one, and the next run publishes it. The caller asks the
   * publisher for a heartbeat to send it now.
   */
  setMainCheckout: (checkoutId: string) => Promise<AccountProjectMainResult>;
  /** Runs started so far. A caller compares two reads to see that a run happened. */
  runCount: () => number;
  /** The last copy upload failed and waits for its retry: the account does not have this machine's copies yet. */
  publishPending: () => boolean;
  /** Clear the account project sync cache (`account-projects.json`). Never touches `projects.json` or repos. */
  purge: () => void;
};

export type AccountProjectMainResult =
  /** `published: false`: saved on this machine; the account gets it on the upload's retry. */
  | { ok: true; checkoutId: string; changed: boolean; published?: boolean }
  | { ok: false; code: "signed_out" | "not_a_copy" | "not_publishing" | "write_failed"; message: string };

// ---------------------------------------------------------------------------
// State file

// The code or class of an error, for logs. The message can quote file content or a path.
function errorReason(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return (error as NodeJS.ErrnoException).code ?? error.name;
}

function emptyState(): AccountProjectSyncState {
  return {
    version: STATE_VERSION,
    userId: null,
    cursor: null,
    projects: {},
    firstFill: null,
    fills: {},
    published: null,
    publishFailures: null,
    mainCheckouts: [],
    repoLookups: {},
  };
}

export function accountProjectStatePath(adeDir: string): string {
  return path.join(adeDir, STATE_FILE);
}

export function readAccountProjectState(adeDir: string, logger?: Logger): AccountProjectSyncState {
  try {
    const parsed = JSON.parse(fs.readFileSync(accountProjectStatePath(adeDir), "utf8")) as Partial<AccountProjectSyncState>;
    if (!parsed || typeof parsed !== "object") return emptyState();
    const version: unknown = parsed.version;
    if (version !== STATE_VERSION && version !== 1) return emptyState();
    // Upgrading from v1 -> v2 preserves cached projects, cursor, and GitHub
    // lookups for immediate offline reads, while flagging `hostedBackfillNeeded`
    // so the next sync performs a one-time full pull with `?hosted=1`.
    return {
      ...emptyState(),
      ...parsed,
      version: STATE_VERSION,
      ...(version === 1 ? { hostedBackfillNeeded: true } : {}),
      projects: parsed.projects && typeof parsed.projects === "object" ? parsed.projects : {},
      mainCheckouts: Array.isArray(parsed.mainCheckouts) ? parsed.mainCheckouts.filter((id) => typeof id === "string") : [],
      repoLookups: parsed.repoLookups && typeof parsed.repoLookups === "object" ? parsed.repoLookups : {},
      fills: parsed.fills && typeof parsed.fills === "object" ? parsed.fills : {},
    };
  } catch (error) {
    // A missing file is the normal first run. Any other failure (a corrupt or
    // unreadable file) resets the state, so the log must say that it happened.
    // Log the error code or class only. A parse error message can quote the file.
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      logger?.warn?.("account_projects.state_read_failed", { error: errorReason(error) });
    }
    return emptyState();
  }
}

function writeState(adeDir: string, state: AccountProjectSyncState): void {
  fs.mkdirSync(adeDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(accountProjectStatePath(adeDir), `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

/** The state for `userId`: the same, or a fresh one that keeps only the GitHub facts and the fill marks. */
function stateForAccount(state: AccountProjectSyncState, userId: string): AccountProjectSyncState {
  if (state.userId === userId) return state;
  const fills = { ...state.fills, ...(state.userId && state.firstFill ? { [state.userId]: state.firstFill } : {}) };
  return { ...emptyState(), userId, repoLookups: state.repoLookups, fills, firstFill: fills[userId] ?? null };
}

// ---------------------------------------------------------------------------
// What `projects.accountList` answers

export type AccountProjectListRpcResult =
  | { state: "signed_out"; projects: [] }
  /** Signed in, but this machine has not read the account's list yet (or the directory has none). */
  | { state: "not_loaded"; projects: [] }
  | {
    state: "ready";
    cursor: number;
    projects: AccountProjectView[];
    /** Merged and removed ids (additive; older readers ignore it). */
    retired?: Array<{ id: string; name: string; mergedInto: string | null; removedAt: number | null }>;
  };

/** The list as this machine last read it, for the signed-in account only. Removed and merged rows are in `retired`, not in `projects`. */
export function readAccountProjectListForRpc(adeDir: string, accountUserId: string | null): AccountProjectListRpcResult {
  if (!accountUserId) return { state: "signed_out", projects: [] };
  const state = readAccountProjectState(adeDir);
  if (state.userId !== accountUserId || state.cursor === null) return { state: "not_loaded", projects: [] };
  const projects = Object.values(state.projects)
    .filter((project) => project.removedAt === null && project.mergedInto === null)
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  // Merged and removed ids, so a link or an old phone that names one is
  // followed or told; only the four fields a reader needs.
  const retired = Object.values(state.projects)
    .filter((project) => project.removedAt !== null || project.mergedInto !== null)
    .map((project) => ({ id: project.id, name: project.name, mergedInto: project.mergedInto, removedAt: project.removedAt }));
  return { state: "ready", cursor: state.cursor, projects, ...(retired.length > 0 ? { retired } : {}) };
}

/** Resolve an `ap_...` account project id for a DAEX slug (`^[a-z0-9]{24}$`) from the cached account project state. */
export function resolveAccountProjectIdByDaexSlug(
  adeDir: string,
  accountUserId: string | null,
  slug: string,
): string | null {
  const cleanSlug = slug.trim().toLowerCase();
  if (!cleanSlug) return null;
  const state = readAccountProjectState(adeDir);
  if (accountUserId && state.userId !== accountUserId) return null;
  for (const project of Object.values(state.projects)) {
    if (project.mergedInto !== null) continue;
    if (accountProjectStableId(project) === cleanSlug) return project.id;
    if (daexSlugFromRemote(project.repoKey) === cleanSlug) return project.id;
    if (project.aliases.some((alias) => daexSlugFromRemote(alias) === cleanSlug)) return project.id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pure helpers

/** The `sub` of a JWT, without checking it: the server checked it; this only binds the answer to its account. */
function tokenSubject(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown };
    return typeof parsed.sub === "string" && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

function pathSegments(rootPath: string): string[] {
  return rootPath.split(/[\\/]+/).filter(Boolean);
}

/** Whether a folder is inside one a tool owns (Windows and POSIX paths alike; names compared without case). */
function isInsideToolFolder(rootPath: string): boolean {
  if (isInsideTempFolder(rootPath)) return true;
  const segments = pathSegments(rootPath).map((segment) => segment.toLowerCase());
  return segments.some((segment, index) =>
    TOOL_SEGMENTS.has(segment) || (segment === "worktrees" && TOOL_WORKTREE_PARENTS.has(segments[index - 1] ?? "")));
}

/**
 * How a registered project counts as a copy: `fill` in a real folder (the
 * first fill may add it), `opened` when the person opened it on purpose in a
 * hidden or scratch folder, and null when it is no copy (a tool's folder, or
 * found in a hidden or scratch folder).
 */
function copyFolderKind(record: Pick<ProjectRecord, "rootPath" | "registrationSource">): "fill" | "opened" | null {
  if (isInsideToolFolder(record.rootPath)) return null;
  const hiddenOrScratch = pathSegments(record.rootPath).some((segment) =>
    SCRATCH_SEGMENT.test(segment) || (segment.startsWith(".") && segment !== "." && segment !== ".."));
  if (!hiddenOrScratch) return "fill";
  return EXPLICIT_SOURCES.has(record.registrationSource) ? "opened" : null;
}

/** Whether the sync sends this folder as a copy at all (not a tool's folder, not a found hidden or scratch one). */
export function isAccountProjectCopyFolder(record: Pick<ProjectRecord, "rootPath" | "registrationSource">): boolean {
  return copyFolderKind(record) !== null;
}

function backoff(base: number, max: number, failures: number): number {
  return Math.min(max, base * 2 ** Math.max(0, Math.min(failures - 1, 20)));
}

function lookupDue(entry: RepoLookupEntry | undefined, now: number): boolean {
  return !entry || entry.nextAt <= now;
}

/** The live account project with a GitHub id that lists this address, or null. */
function projectNaming(projects: Record<string, AccountProjectView>, repoKey: string): AccountProjectView | null {
  return Object.values(projects).find((row) => row.repoId != null && row.removedAt === null && row.mergedInto === null
    && (row.repoKey === repoKey || row.aliases.includes(repoKey))) ?? null;
}

/**
 * `onAccount`: the account lists a repository with a GitHub id at this
 * address, so "not found" most likely means that this computer can't read it
 * yet (its GitHub sign-in is still on the way). It is asked again soon, less
 * and less often, not a day later.
 */
function nextLookupEntry(previous: RepoLookupEntry | undefined, result: GithubRepoLookupResult, now: number, onAccount = false): RepoLookupEntry {
  switch (result.kind) {
    case "found":
      return {
        status: "found",
        repoId: result.repoId,
        owner: result.owner,
        name: result.name,
        defaultBranch: result.defaultBranch,
        checkedAt: now,
        foundAt: now,
        failures: 0,
        nextAt: now + LOOKUP_REFRESH_MS,
      };
    case "not_found": {
      // Keep an id found before: a repository that turned private for this
      // credential is still the same repository.
      const failures = onAccount && !previous?.repoId ? (previous?.failures ?? 0) + 1 : 0;
      const wait = failures > 0 ? backoff(LOOKUP_BACKOFF_BASE_MS, LOOKUP_NOT_FOUND_RETRY_MS, failures) : LOOKUP_NOT_FOUND_RETRY_MS;
      return { ...previous, status: previous?.repoId ? "found" : "not_found", checkedAt: now, failures, nextAt: now + wait };
    }
    case "unsupported":
      return { status: "unsupported", checkedAt: now, failures: 0, nextAt: now + LOOKUP_UNSUPPORTED_RETRY_MS };
    case "unavailable": {
      const failures = (previous?.failures ?? 0) + 1;
      return {
        ...previous,
        status: previous?.repoId ? "found" : "unavailable",
        checkedAt: now,
        failures,
        nextAt: now + backoff(LOOKUP_BACKOFF_BASE_MS, LOOKUP_BACKOFF_MAX_MS, failures),
      };
    }
  }
}

type CopyIdentity =
  | ({ kind: "github" } & GithubRepoIdentity)
  | { kind: "daex"; host: "daex"; owner: "p"; name: string; repoKey: string; slug: string }
  | { kind: "local"; host: "local"; owner: "local"; name: string; repoKey: string; checkoutId: string };

type Candidate = {
  record: ProjectRecord;
  identity: CopyIdentity;
  /** The first fill may add it: it is in a real folder (`copyFolderKind` is `fill`) and GitHub-hosted. */
  autoFill: boolean;
};

/** The account project a copy matches in the list held here, following merges. */
function matchProject(
  projects: Record<string, AccountProjectView>,
  copy: { host: string; repoKey: string; canonicalRepoKey?: string | null; repoId?: number | null },
): AccountProjectView | null {
  const values = Object.values(projects);
  let found = (copy.repoId != null
    ? values.find((project) => project.mergedInto === null && project.host === copy.host && project.repoId === copy.repoId)
    : undefined)
    ?? values.find((project) =>
      project.repoKey === copy.repoKey
      || project.aliases.includes(copy.repoKey)
      || (copy.canonicalRepoKey != null && project.aliases.includes(copy.canonicalRepoKey)))
    ?? null;
  for (let hops = 0; found?.mergedInto && hops < 8; hops += 1) found = projects[found.mergedInto] ?? null;
  return found;
}

/** Folders of one repository on this machine share this key: the repository id when known, else the origin/repoKey. */
function copyGroupKey(identity: CopyIdentity, state: AccountProjectSyncState): string {
  if (identity.kind === "github") {
    const lookup = state.repoLookups[identity.repoKey];
    return lookup?.repoId ? `id:${identity.host}:${lookup.repoId}` : `key:${identity.repoKey}`;
  }
  return `key:${identity.repoKey}`;
}

/**
 * The main copies after a person picks `checkoutId`: it replaces the main of
 * its repository, and the mains of other repositories stay. Pure.
 */
export function pickMainCheckout(args: {
  mainCheckouts: readonly string[];
  checkoutId: string;
  /** Every folder of the picked folder's repository on this machine. */
  sameRepository: ReadonlySet<string>;
  resolveMoved: (checkoutId: string) => string | null;
}): string[] {
  const kept = args.mainCheckouts.filter((id) => !args.sameRepository.has(args.resolveMoved(id) ?? id));
  return [...new Set([...kept, args.checkoutId])].sort();
}

/**
 * The copies to publish. One main copy per repository on this machine: the
 * one chosen before while its folder is still listed (it moves with a
 * project move), else the most recently opened.
 */
function buildCopies(args: {
  candidates: Candidate[];
  state: AccountProjectSyncState;
  resolveMoved: (checkoutId: string) => string | null;
  now: number;
  autoAdd: boolean;
}): { copies: AccountProjectCopyInput[]; mainCheckouts: string[] } {
  const { candidates, state, now } = args;
  const ordered = [...candidates]
    .sort((left, right) => right.record.lastOpenedAt - left.record.lastOpenedAt || left.record.projectId.localeCompare(right.record.projectId))
    .slice(0, ACCOUNT_PROJECT_MAX_COPIES_PER_MACHINE);
  const sticky = new Set(state.mainCheckouts.map((id) => args.resolveMoved(id) ?? id));
  const groupKey = (candidate: Candidate) => copyGroupKey(candidate.identity, state);
  const mainByGroup = new Map<string, string>();
  for (const candidate of ordered) {
    if (sticky.has(candidate.record.projectId) && !mainByGroup.has(groupKey(candidate))) {
      mainByGroup.set(groupKey(candidate), candidate.record.projectId);
    }
  }
  for (const candidate of ordered) {
    if (!mainByGroup.has(groupKey(candidate))) mainByGroup.set(groupKey(candidate), candidate.record.projectId);
  }
  // The server reads the copies in order and adds a project only for an
  // `auto` copy. Copies the first fill may add go first, so a newer hidden
  // copy of the same repository finds the project they add. The order
  // depends on the folder only, so it stays the same after the fill.
  const sent = [...ordered].sort((left, right) => Number(right.autoFill) - Number(left.autoFill));
  const copies = sent.map((candidate): AccountProjectCopyInput => {
    if (candidate.identity.kind === "github") {
      const lookup = state.repoLookups[candidate.identity.repoKey];
      const found = lookup?.repoId ? lookup : null;
      const owner = found?.owner ?? candidate.identity.owner;
      const name = found?.name ?? candidate.identity.name;
      return {
        host: candidate.identity.host,
        owner,
        name,
        repoKey: candidate.identity.repoKey,
        canonicalRepoKey: found ? githubRepoKey(candidate.identity.host, owner, name) : null,
        repoId: found?.repoId ?? null,
        defaultBranch: found?.defaultBranch ?? null,
        checkoutId: candidate.record.projectId,
        rootPath: candidate.record.rootPath,
        isMain: mainByGroup.get(groupKey(candidate)) === candidate.record.projectId,
        add: args.autoAdd && candidate.autoFill && now - candidate.record.lastOpenedAt <= FIRST_FILL_WINDOW_MS ? "auto" : "none",
      };
    }
    // DAEX-hosted and local-only copies never use `add: "auto"`; they link to
    // server-created (`POST /account/projects/hosted`) or explicitly added rows.
    return {
      host: candidate.identity.host,
      owner: candidate.identity.owner,
      name: candidate.identity.name,
      repoKey: candidate.identity.repoKey,
      canonicalRepoKey: null,
      repoId: null,
      defaultBranch: null,
      checkoutId: candidate.record.projectId,
      rootPath: candidate.record.rootPath,
      isMain: mainByGroup.get(groupKey(candidate)) === candidate.record.projectId,
      add: "none",
    };
  });
  return { copies, mainCheckouts: [...mainByGroup.values()].sort() };
}

/** What, if it changes, needs a publish: the copies (without `add`) and how the account knows each one now. */
function publishDigest(machineKey: string, copies: AccountProjectCopyInput[], state: AccountProjectSyncState): string {
  const known = copies.map((copy) => {
    const project = matchProject(state.projects, copy);
    return project ? `${project.id}:${project.removedAt === null ? 1 : 0}` : "-";
  });
  const body = {
    machineKey,
    fill: state.firstFill !== null,
    copies: copies.map(({ add: _add, ...copy }) => copy),
    known,
  };
  return "v2:" + createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

// ---------------------------------------------------------------------------
// The service

export function createAccountProjectSync(options: AccountProjectSyncOptions): AccountProjectSync {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? {};
  let running: Promise<void> | null = null;
  let queued: AccountProjectHeartbeat | null = null;
  let stopped = false;
  let runs = 0;
  /** New folders the last check held back because it could not read them. */
  let unreadFolders = 0;
  /** List reads that failed in a row; the next one waits a backoff, not 30 minutes. */
  let pullFailures = 0;
  /**
   * What the last full run left behind. This brain is the only writer of the
   * state file, so an equal heartbeat with nothing due skips the run without
   * reading it: one `stat` of `projects.json` and a string compare.
   */
  let lastGate: {
    userId: string;
    key: string;
    at: number;
    stateCursor: number | null;
    firstFillAt: number | null;
    publishNextAt: number | null;
    /** When something falls due with no new input: a held GitHub answer, or a retry of a failed list read. */
    dueAt: number;
  } | null = null;
  let purgeGeneration = 0;
  const gateKey = (args: {
    userId: string;
    machineKey: string;
    eventCursor: number | null;
    stateCursor: number | null;
    firstFillAt: number | null;
    publishBlocked: boolean;
  }): string => JSON.stringify([
    args.userId, args.machineKey, args.eventCursor, args.stateCursor, registryStamp(), args.firstFillAt, args.publishBlocked,
  ]);

  const request = async <T>(
    event: AccountProjectHeartbeat,
    method: "GET" | "PUT",
    pathAndQuery: string,
    body?: unknown,
  ): Promise<{ ok: true; value: T } | { ok: false; status: number | null }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(new URL(pathAndQuery, event.baseUrl), {
        method,
        headers: {
          authorization: `Bearer ${event.accessToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, status: response.status };
      }
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > ACCOUNT_PROJECT_LIST_MAX_BYTES) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, status: null };
      }
      const text = await response.text();
      if (text.length > ACCOUNT_PROJECT_LIST_MAX_BYTES) return { ok: false, status: null };
      return { ok: true, value: JSON.parse(text) as T };
    } catch {
      return { ok: false, status: null };
    } finally {
      clearTimeout(timer);
    }
  };

  /** Read what changed since the cursor held, into `state`. False when the read failed. */
  const pull = async (event: AccountProjectHeartbeat, state: AccountProjectSyncState): Promise<boolean> => {
    const query = state.cursor === null || state.hostedBackfillNeeded ? "?hosted=1" : `?hosted=1&since=${state.cursor}`;
    const result = await request<AccountProjectListResponse>(event, "GET", `${ACCOUNT_PROJECT_PATHS.root}${query}`);
    if (!result.ok || !Array.isArray(result.value?.projects) || typeof result.value.cursor !== "number") {
      pullFailures += 1;
      logger.warn?.("account_projects.pull_failed", { status: result.ok ? "bad_body" : result.status, failures: pullFailures });
      return false;
    }
    pullFailures = 0;
    const page = result.value;
    const projects = page.reset ? {} : { ...state.projects };
    for (const project of page.projects) projects[project.id] = project;
    state.projects = projects;
    state.cursor = page.cursor;
    delete state.hostedBackfillNeeded;
    return true;
  };

  const eligibleCandidates = async (machineKey: string, userId: string): Promise<Candidate[]> => {
    const withIdentity: Candidate[] = [];
    for (const record of options.registry.list()) {
      if (record.catalogVisibility !== "recent" || record.registrationSource === "test") continue;
      const kind = copyFolderKind(record);
      if (!kind) continue;
      const github = githubRepoIdentityFromOrigin(record.gitOriginUrl);
      if (github) {
        withIdentity.push({ record, identity: { kind: "github", ...github }, autoFill: kind === "fill" });
        continue;
      }
      const daex = daexRepoIdentityFromOrigin(record.gitOriginUrl);
      if (daex) {
        withIdentity.push({
          record,
          identity: {
            kind: "daex",
            host: "daex",
            owner: "p",
            name: record.displayName?.trim() || daex.slug,
            repoKey: daex.repoKey,
            slug: daex.slug,
          },
          autoFill: false,
        });
        continue;
      }
      if (!record.gitOriginUrl && machineKey && record.accountProjectId) {
        withIdentity.push({
          record,
          identity: {
            kind: "local",
            host: "local",
            owner: "local",
            name: record.displayName?.trim() || path.basename(record.rootPath) || record.projectId,
            repoKey: `local:${machineKey}:${record.projectId}`,
            checkoutId: record.projectId,
          },
          autoFill: false,
        });
      }
    }
    // A folder that is gone is not a copy. A drive that is not plugged in, or
    // a check that ran out of time, keeps the copy: it is still the person's.
    // Nor is a Git worktree: its repository's copy is its main checkout. A
    // folder whose Git files gave no answer may be one, also when the folder
    // itself is there. So only a copy this account already has stays; any
    // other is published once it is read.
    const marks = await options.readFolderMarks(withIdentity.map((candidate) => candidate.record), { budgetMs: FOLDER_READ_BUDGET_MS });
    let unread = 0;
    const eligible = withIdentity.filter(({ record }, index) => {
      const mark = marks[index]!;
      if (mark.exists === false || isLinkedWorktree(mark)) return false;
      if (mark.worktreeOf === null || (record.accountProjectId && record.accountProjectUserId === userId)) return true;
      unread += 1;
      return false;
    });
    unreadFolders = unread;
    return eligible;
  };

  /** GitHub's answer at one address. Never throws. */
  const lookUp = async (identity: GithubRepoIdentity): Promise<GithubRepoLookupResult> => {
    try {
      return await options.lookupRepo({ host: identity.host, owner: identity.owner, name: identity.name });
    } catch (error) {
      logger.warn?.("account_projects.repo_lookup_threw", { error: errorReason(error) });
      return { kind: "unavailable", reason: "lookup_threw" };
    }
  };

  const runLookups = async (candidates: Candidate[], state: AccountProjectSyncState, limit: number): Promise<void> => {
    const githubCandidates = candidates.filter(
      (candidate): candidate is Candidate & { identity: { kind: "github" } & GithubRepoIdentity } =>
        candidate.identity.kind === "github",
    );
    const at = now();
    const proofKeys = new Map<string, GithubRepoIdentity>();
    const oldAddresses = new Set<string>();
    const projects = Object.values(state.projects);
    for (const candidate of githubCandidates) {
      const repoId = state.repoLookups[candidate.identity.repoKey]?.repoId;
      const project = projects.find((row) =>
        row.mergedInto === null && row.removedAt === null && row.host === candidate.identity.host
        && (repoId == null ? row.aliases.includes(candidate.identity.repoKey) : row.repoId === repoId));
      if (!project) continue;
      for (const alias of new Set([...project.aliases, candidate.identity.repoKey])) {
        if (alias !== project.repoKey) oldAddresses.add(alias);
        if (alias === candidate.identity.repoKey) continue;
        const identity = githubRepoIdentityFromOrigin(`https://${alias.slice("repo:".length)}`);
        if (identity?.repoKey === alias) proofKeys.set(alias, identity);
      }
    }
    // A checkout still on the DAEX address of a published project (its origin
    // could not be moved) needs GitHub's id at the current address, or it
    // never reads what the other computers save there (`repositoryKeys`).
    for (const candidate of candidates) {
      if (candidate.identity.kind !== "daex") continue;
      const project = projectNaming(state.projects, candidate.identity.repoKey);
      const identity = project ? githubRepoIdentityFromOrigin(`https://${project.repoKey.slice("repo:".length)}`) : null;
      if (identity && identity.repoKey === project?.repoKey) proofKeys.set(identity.repoKey, identity);
    }
    const candidateKeys = new Set([...githubCandidates.map((candidate) => candidate.identity.repoKey), ...proofKeys.keys()]);
    for (const [repoKey, entry] of Object.entries(state.repoLookups)) {
      if (!candidateKeys.has(repoKey) && entry.nextAt <= at) state.repoLookups[repoKey] = { ...entry, nextAt: at + LOOKUP_NOT_FOUND_RETRY_MS };
    }
    const isDue = (repoKey: string): boolean => {
      const entry = state.repoLookups[repoKey];
      if (lookupDue(entry, at)) return true;
      if (entry!.checkedAt > at || (entry!.foundAt ?? 0) > at) return true;
      return oldAddresses.has(repoKey) && entry!.repoId != null && (entry!.foundAt ?? 0) <= at - ACCOUNT_PROJECT_FRESH_PROOF_MS && entry!.checkedAt <= at - FRESH_PROOF_RETRY_MS;
    };
    const due = [...new Map([
      ...githubCandidates.map((candidate) => [candidate.identity.repoKey, candidate.identity] as const),
      ...proofKeys.entries(),
    ].filter(([repoKey]) => isDue(repoKey))).values()]
      .slice(0, limit);
    for (let index = 0; index < due.length; index += LOOKUP_CONCURRENCY) {
      await Promise.all(due.slice(index, index + LOOKUP_CONCURRENCY).map(async (identity) => {
        const result = await lookUp(identity);
        const onAccount = projectNaming(state.projects, identity.repoKey) !== null;
        const next = nextLookupEntry(state.repoLookups[identity.repoKey], result, now(), onAccount);
        // An old address is asked again when its found answer goes stale.
        if (oldAddresses.has(identity.repoKey) && result.kind === "found") next.nextAt = Math.min(next.nextAt, next.checkedAt + ACCOUNT_PROJECT_FRESH_PROOF_MS);
        state.repoLookups[identity.repoKey] = next;
      }));
    }
    if (due.length > 0) {
      const counts: Record<string, number> = {};
      for (const identity of due) {
        const status = state.repoLookups[identity.repoKey]?.status ?? "unknown";
        counts[status] = (counts[status] ?? 0) + 1;
      }
      logger.info?.("account_projects.repo_lookups", { count: due.length, ...counts });
    }
  };

  /** The registry links for every record: set on linked copies, cleared everywhere else. */
  const writeLinks = (
    userId: string,
    copies: AccountProjectCopyInput[],
    linked: Map<string, string>,
    state: AccountProjectSyncState,
  ): void => {
    const copyByCheckout = new Map(copies.map((copy) => [copy.checkoutId, copy] as const));
    const links: ProjectAccountLink[] = [];
    for (const record of options.registry.list()) {
      const identity = githubRepoIdentityFromOrigin(record.gitOriginUrl);
      const copy = copyByCheckout.get(record.projectId);
      const repoKey = daexRepoIdentityFromOrigin(record.gitOriginUrl)?.repoKey ?? identity?.repoKey
        // A project with no remote is its own address.
        ?? (!record.gitOriginUrl && copy?.host === "local" ? copy.repoKey : null);
      const repoId = identity ? state.repoLookups[identity.repoKey]?.repoId ?? null : null;
      // The copy was published for the address its origin had then. A checkout
      // whose origin moved to another address while this sync ran gets no
      // account link now (the next sync links it from its new origin): saving
      // the old repository's project id with the new origin would send work
      // meant for the old repository here.
      const stillThatAddress = copy != null && repoKey === copy.repoKey;
      const projectId = stillThatAddress ? linked.get(record.projectId) ?? null : null;
      links.push({
        projectId: record.projectId,
        githubRepoId: repoId ?? (record.githubRepoId ?? null),
        accountProjectId: projectId,
        accountProjectUserId: projectId ? userId : null,
        // The origin these links were worked out for: saved with them.
        gitOriginUrl: record.gitOriginUrl,
      });
    }
    try {
      const changed = options.registry.setAccountLinks(links);
      if (changed > 0) logger.info?.("account_projects.registry_links_written", { changed });
    } catch (error) {
      logger.warn?.("account_projects.registry_links_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const registryStamp = (): string => {
    try {
      const stat = fs.statSync(options.registry.path);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "none";
    }
  };

  /**
   * Moves the checkouts of projects that were published on another computer
   * from their DAEX address to GitHub. Returns whether one moved.
   */
  const migrateOrigins = async (candidates: Candidate[], state: AccountProjectSyncState, userId: string): Promise<boolean> => {
    let moved = false;
    for (const candidate of candidates) {
      if (candidate.identity.kind !== "daex") continue;
      if (stopped || options.getAccountUserId() !== userId) break;
      const { migratePublishedOrigin } = await import("../../../../desktop/src/main/services/projects/publishedOrigin");
      const migrated = await migratePublishedOrigin(candidate.record.rootPath, candidate.record.gitOriginUrl, Object.values(state.projects))
        .catch((error) => { logger.warn?.("account_projects.origin_migration_failed", { reason: errorReason(error) }); return null; });
      if (!migrated) continue;
      options.registry.invalidateOriginCache?.(candidate.record.rootPath);
      candidate.record = { ...candidate.record, gitOriginUrl: migrated.url };
      candidate.identity = { kind: "github", ...migrated.identity };
      // An answer from before the move is asked again, except this project's own id.
      const id = projectNaming(state.projects, migrated.identity.repoKey)?.repoId;
      if (state.repoLookups[migrated.identity.repoKey]?.repoId !== id) delete state.repoLookups[migrated.identity.repoKey];
      moved = true;
    }
    if (moved) options.onOriginMigrated?.();
    return moved;
  };

  /**
   * Asks GitHub at once for the checkouts here whose address the account lists
   * and whose id this computer lacks: a checkout that just moved from its DAEX
   * address, by this brain or by the app or the Publish that ran here. Until
   * then it can't read what the account keeps under the DAEX address
   * (`repositoryKeys`). Only a found answer is kept. A cloud computer can
   * still be reading the account's GitHub sign-in (`onOriginMigrated`), and a
   * private repository is not found without it, so the next heartbeat asks
   * again. Returns whether one was found.
   */
  const lookUpUnproved = async (candidates: Candidate[], state: AccountProjectSyncState): Promise<boolean> => {
    let found = 0;
    const unproved = new Map<string, GithubRepoIdentity>();
    for (const { identity } of candidates) {
      if (identity.kind !== "github" || !lookupDue(state.repoLookups[identity.repoKey], now())) continue;
      if (!state.repoLookups[identity.repoKey]?.repoId && projectNaming(state.projects, identity.repoKey)) unproved.set(identity.repoKey, identity);
    }
    const asked = [...unproved.values()].slice(0, LOOKUPS_PER_RUN);
    for (let index = 0; index < asked.length; index += LOOKUP_CONCURRENCY) {
      await Promise.all(asked.slice(index, index + LOOKUP_CONCURRENCY).map(async (identity) => {
        const result = await lookUp(identity);
        if (result.kind !== "found") return;
        state.repoLookups[identity.repoKey] = nextLookupEntry(undefined, result, now());
        found += 1;
      }));
    }
    if (asked.length > 0) logger.info?.("account_projects.unproved_repo_lookups", { count: asked.length, found });
    return found > 0;
  };

  let stopWatching: (() => void) | undefined;
  let latest: AccountProjectHeartbeat | null = null;
  const watch = (event: AccountProjectHeartbeat, userId: string) => {
    if (!options.watchChanges) return;
    if (latest && (tokenSubject(latest.accessToken) !== userId || latest.baseUrl !== event.baseUrl)) {
      stopWatching?.();
      stopWatching = undefined;
    }
    latest = event;
    stopWatching ??= watchAccountProjects({
      fetchImpl,
      async credentials() {
        if (!latest || options.getAccountUserId() !== userId) return null;
        const state = readAccountProjectState(options.adeDir);
        if (state.userId !== userId || state.cursor == null) return null;
        return { ...latest, cursor: state.cursor };
      },
      changed: (cursor) => exclusive(async () => {
        const gen = purgeGeneration;
        if (!latest || stopped || options.getAccountUserId() !== userId) return;
        const state = readAccountProjectState(options.adeDir);
        if (state.userId !== userId || state.cursor === cursor) return;
        if (!await pull(latest, state)) throw new Error("Project refresh failed");
        if (stopped || options.getAccountUserId() !== userId) return;
        // Now, not at the next heartbeat: until then a push here goes to the frozen DAEX copy.
        const candidates = await eligibleCandidates(latest.machineKey, userId);
        await migrateOrigins(candidates, state, userId);
        if (gen !== purgeGeneration || stopped || options.getAccountUserId() !== userId) return;
        writeState(options.adeDir, state);
        lastGate = null;
        options.onListChanged?.();
        // After the list is saved: a slow GitHub must not hold it back.
        if (!await lookUpUnproved(candidates, state)) return;
        if (gen !== purgeGeneration || stopped || options.getAccountUserId() !== userId) return;
        writeState(options.adeDir, state);
        options.onListChanged?.();
      }),
    });
  };

  const runOnce = async (event: AccountProjectHeartbeat): Promise<void> => {
    const gen = purgeGeneration;
    runs += 1;
    // Old directory: no project list there.
    if (event.accountProjectsCursor === null) return;
    const userId = tokenSubject(event.accessToken);
    // Only for the account the token belongs to, and only while it is still
    // the one signed in here (an account switch can race the heartbeat).
    if (!userId || options.getAccountUserId() !== userId) return;
    if (event.accountOwnerId && event.accountOwnerId !== userId) return;

    if (stopWatching) watch(event, userId);
    const at = now();
    // A new folder shows as a registry change (the stamp in the key), so only
    // lookups already held can fall due without one.
    if (lastGate?.userId === userId) {
      const key = gateKey({
        userId,
        machineKey: event.machineKey,
        eventCursor: event.accountProjectsCursor,
        stateCursor: lastGate.stateCursor,
        firstFillAt: lastGate.firstFillAt,
        publishBlocked: lastGate.publishNextAt !== null && lastGate.publishNextAt > at,
      });
      if (key === lastGate.key && at < lastGate.dueAt && at - lastGate.at < FULL_RECHECK_MS) return;
    }

    const loaded = readAccountProjectState(options.adeDir, logger);
    const state = stateForAccount(loaded, userId);
    const switched = state !== loaded;
    if (switched) logger.info?.("account_projects.account_changed", { hadAccount: loaded.userId !== null });
    const publishBlocked = state.publishFailures !== null && state.publishFailures.nextAt > at;
    const listBefore = JSON.stringify(state.projects);

    let dirty = switched;
    if (state.cursor !== event.accountProjectsCursor || state.hostedBackfillNeeded) {
      if (await pull(event, state)) dirty = true;
    }
    // Signed out or switched while the read ran: drop what was read.
    if (options.getAccountUserId() !== userId) return;

    const candidates = await eligibleCandidates(event.machineKey, userId);
    if (await migrateOrigins(candidates, state, userId)) dirty = true;
    if (stopped || options.getAccountUserId() !== userId) return;
    const lookupsBefore = JSON.stringify(state.repoLookups);
    await runLookups(candidates, state, state.firstFill ? LOOKUPS_PER_RUN : LOOKUPS_PER_FIRST_FILL);
    if (JSON.stringify(state.repoLookups) !== lookupsBefore) dirty = true;
    // The folder checks and GitHub took time: publish nothing for an account
    // that is not the one signed in any more, or from a brain that stopped.
    if (stopped || options.getAccountUserId() !== userId) return;

    const autoAdd = state.firstFill === null && !options.isDevTestMachine();
    const { copies, mainCheckouts } = buildCopies({
      candidates,
      state,
      resolveMoved: (id) => options.registry.resolveMovedProjectId(id),
      now: at,
      autoAdd,
    });
    if (JSON.stringify(mainCheckouts) !== JSON.stringify(state.mainCheckouts)) {
      state.mainCheckouts = mainCheckouts;
      dirty = true;
    }
    const digest = publishDigest(event.machineKey, copies, state);
    const needsPublish = state.published?.digest !== digest || state.published.machineKey !== event.machineKey;

    if (needsPublish && !publishBlocked) {
      const body: AccountProjectCopiesRequest = { machineKey: event.machineKey, copies };
      const result = await request<AccountProjectCopiesResponse>(event, "PUT", ACCOUNT_PROJECT_PATHS.copies + "?hosted=1", body);
      if (stopped || gen !== purgeGeneration || options.getAccountUserId() !== userId) return;
      if (result.ok && Array.isArray(result.value?.copies)) {
        const linked = new Map<string, string>();
        const statuses: Record<string, number> = {};
        for (const copy of result.value.copies) {
          statuses[copy.status] = (statuses[copy.status] ?? 0) + 1;
          if (copy.status === "linked" && copy.projectId) linked.set(copy.checkoutId, copy.projectId);
        }
        const wasFill = state.firstFill === null;
        if (wasFill) {
          state.firstFill = { at, machineKey: event.machineKey };
          state.fills = { ...state.fills, [userId]: state.firstFill };
        }
        state.publishFailures = null;
        // A copy the account had no room for leaves the digest empty, so the
        // next full recheck (30 minutes) sends it again: another machine may
        // have freed room, and nothing else here would resend it.
        const limited = statuses.limit ?? 0;
        if (typeof result.value.cursor === "number" && result.value.cursor !== state.cursor) await pull(event, state);
        if (stopped || gen !== purgeGeneration || options.getAccountUserId() !== userId) return;
        // Stored from the list as it is after this publish, so the next
        // heartbeat finds nothing to send.
        state.published = {
          digest: limited > 0 ? "" : publishDigest(event.machineKey, copies, state),
          machineKey: event.machineKey,
          at,
        };
        writeLinks(userId, copies, linked, state);
        logger.info?.("account_projects.published", { copies: copies.length, firstFill: wasFill, autoAdd: wasFill && autoAdd, ...statuses });
      } else {
        const count = (state.publishFailures?.count ?? 0) + 1;
        state.publishFailures = { count, nextAt: at + backoff(PUBLISH_BACKOFF_BASE_MS, PUBLISH_BACKOFF_MAX_MS, count) };
        logger.warn?.("account_projects.publish_failed", { status: result.ok ? "bad_body" : result.status, failures: count });
      }
      dirty = true;
    } else if (!needsPublish && dirty) {
      if (stopped || gen !== purgeGeneration) return;
      // A list change that does not touch this machine's copies can still
      // change a link (a project merged elsewhere): keep the registry right.
      const linked = new Map<string, string>();
      for (const copy of copies) {
        const project = matchProject(state.projects, copy);
        if (project && project.removedAt === null && project.copies.some((held) => held.checkoutId === copy.checkoutId && held.machineKey === event.machineKey)) {
          linked.set(copy.checkoutId, project.id);
        }
      }
      writeLinks(userId, copies, linked, state);
    }

    if (stopped || gen !== purgeGeneration) return;
    let persisted = true;
    if (dirty) {
      try {
        writeState(options.adeDir, state);
      } catch (error) {
        persisted = false;
        logger.warn?.("account_projects.state_write_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (persisted && state.cursor != null && !stopWatching) watch(event, userId);
    if (dirty && persisted && JSON.stringify(state.projects) !== listBefore) {
      try {
        options.onListChanged?.();
      } catch (error) {
        logger.warn?.("account_projects.change_notice_failed", { error: errorReason(error) });
      }
    }
    // After the registry write, so the stamp in the key is the one it left.
    // A state that did not reach the file is read again next time.
    const publishNextAt = state.publishFailures?.nextAt ?? null;
    lastGate = persisted
      ? {
        userId,
        key: gateKey({
          userId,
          machineKey: event.machineKey,
          eventCursor: event.accountProjectsCursor,
          stateCursor: state.cursor,
          firstFillAt: state.firstFill?.at ?? null,
          publishBlocked: publishNextAt !== null && publishNextAt > now(),
        }),
        at,
        stateCursor: state.cursor,
        firstFillAt: state.firstFill?.at ?? null,
        publishNextAt,
        dueAt: Math.min(
          Infinity,
          ...Object.values(state.repoLookups).map((entry) => entry.nextAt),
          // The list read failed and the cursor still lags: try again after a backoff.
          ...(pullFailures > 0 && state.cursor !== event.accountProjectsCursor
            ? [at + backoff(PULL_BACKOFF_BASE_MS, PULL_BACKOFF_MAX_MS, pullFailures)]
            : []),
          ...(unreadFolders > 0 ? [at + UNREAD_FOLDER_RECHECK_MS] : []),
        ),
      }
      : null;
  };

  const drain = async (event: AccountProjectHeartbeat): Promise<void> => {
    let next: AccountProjectHeartbeat | null = event;
    while (next && !stopped) {
      const current: AccountProjectHeartbeat = next;
      queued = null;
      try {
        await runOnce(current);
      } catch (error) {
        logger.warn?.("account_projects.sync_failed", { error: error instanceof Error ? error.message : String(error) });
      }
      next = queued;
    }
  };

  /** Starts the drain of a heartbeat that arrived while something else held the turn. */
  const drainQueued = (): void => {
    const next = queued;
    if (!next || stopped || running) return;
    queued = null;
    running = drain(next).finally(() => {
      running = null;
      drainQueued();
    });
  };

  /** Work that must not overlap a run: it reads and writes the same state file. */
  const exclusive = async <T>(work: () => Promise<T>): Promise<T> => {
    while (running) await running;
    const current = work();
    running = current.then(() => undefined, () => undefined).finally(() => {
      running = null;
      drainQueued();
    });
    return await current;
  };

  const setMainCheckout = (rawCheckoutId: string): Promise<AccountProjectMainResult> => exclusive(async () => {
    const gen = purgeGeneration;
    const requested = rawCheckoutId.trim();
    const checkoutId = (requested && options.registry.resolveMovedProjectId(requested)) || requested;
    if (stopped) {
      return { ok: false, code: "not_publishing", message: `This computer is not sending its projects to your ${BRAND.NAME} account right now.` };
    }
    const userId = options.getAccountUserId();
    if (!userId) return { ok: false, code: "signed_out", message: `Sign in to ${BRAND.NAME} on this computer first.` };
    const loadedBefore = readAccountProjectState(options.adeDir, logger);
    const machineKeyHint = stateForAccount(loadedBefore, userId).published?.machineKey ?? "";
    const candidates = await eligibleCandidates(machineKeyHint, userId);
    const target = candidates.find((candidate) => candidate.record.projectId === checkoutId);
    if (!target) {
      return { ok: false, code: "not_a_copy", message: `That folder is not a GitHub project ${BRAND.NAME} lists on this computer.` };
    }
    // Signed out or switched while the folders were checked.
    if (stopped || options.getAccountUserId() !== userId) {
      return { ok: false, code: "signed_out", message: `The ${BRAND.NAME} account on this computer changed. Try again.` };
    }
    const loaded = readAccountProjectState(options.adeDir, logger);
    const state = stateForAccount(loaded, userId);
    const key = copyGroupKey(target.identity, state);
    const sameRepository = new Set(candidates
      .filter((candidate) => copyGroupKey(candidate.identity, state) === key)
      .map((candidate) => candidate.record.projectId));
    const next = pickMainCheckout({
      mainCheckouts: state.mainCheckouts,
      checkoutId,
      sameRepository,
      resolveMoved: (id) => options.registry.resolveMovedProjectId(id),
    });
    const changed = JSON.stringify(next) !== JSON.stringify(state.mainCheckouts);
    if (gen !== purgeGeneration) {
      return { ok: false, code: "signed_out", message: `The ${BRAND.NAME} account on this computer changed. Try again.` };
    }
    if (changed || state !== loaded) {
      state.mainCheckouts = next;
      try {
        writeState(options.adeDir, state);
      } catch (error) {
        logger.warn?.("account_projects.main_write_failed", { error: errorReason(error) });
        return { ok: false, code: "write_failed", message: `${BRAND.NAME} could not save the change on this computer.` };
      }
    }
    // The next heartbeat runs in full and publishes the new main copy.
    lastGate = null;
    logger.info?.("account_projects.main_set", { changed, folders: sameRepository.size });
    return { ok: true, checkoutId, changed };
  });

  /**
   * Clear the account project sync cache (`account-projects.json`). Never
   * touches `projects.json` or any repository on disk.
   */
  const purge = (): void => {
    stopWatching?.();
    stopWatching = undefined;
    latest = null;
    purgeGeneration += 1;
    queued = null;
    lastGate = null;
    try {
      fs.rmSync(accountProjectStatePath(options.adeDir), { force: true, maxRetries: 3, retryDelay: 50 });
    } catch (error) {
      logger.warn?.("account_projects.purge_failed", { error: errorReason(error) });
    }
  };

  return {
    afterHeartbeat(event) {
      if (stopped) return;
      if (running) {
        queued = event;
        return;
      }
      running = drain(event).finally(() => {
        running = null;
        drainQueued();
      });
    },
    setMainCheckout,
    runCount: () => runs,
    publishPending() {
      const userId = options.getAccountUserId();
      if (!userId) return false;
      return stateForAccount(readAccountProjectState(options.adeDir, logger), userId).publishFailures !== null;
    },
    async idle() {
      while (running) await running;
    },
    stop() {
      stopWatching?.();
      latest = null;
      stopped = true;
      queued = null;
    },
    purge,
  };
}

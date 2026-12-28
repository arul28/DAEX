/**
 * Work copies: where a chat on another machine runs its commands here.
 *
 * `ade shell start --machine <this machine> -- <command>` runs a command for a
 * chat that lives elsewhere. The chat's code stays on its own machine; this
 * service keeps a plain git worktree of the same repository for that chat,
 * detached at the chat's commit, with the chat's uncommitted changes applied.
 * It is not a lane: nothing lists it in Lanes, it has no chat and no branch.
 *
 * Rules:
 *  - Created on the first command, never in advance. Nothing is installed:
 *    deps and build output appear only when a command makes them, and stay
 *    between runs because a sync never removes ignored files.
 *  - Git moves code. The chat's commit must be on origin; its uncommitted
 *    changes travel as one patch. Work done HERE reaches the chat only through
 *    git (commit and push here, pull there).
 *  - Never lose work. A sync resets the copy, so it refuses while the copy
 *    holds changes nobody synced in: unpushed commits, or edits since the last
 *    sync. The caller then runs without a sync (to commit and push them) or
 *    discards them on purpose. The idle and low-disk cleanups skip such a copy.
 *  - One thing at a time. A copy is busy from its sync until the command it
 *    was synced for has started and while that command runs; a second synced
 *    command is refused rather than resetting files under the first.
 *  - Never clutter. A copy is deleted when its chat asks, when its chat is
 *    deleted or archived on its own machine, after a week unused, and first
 *    when the disk runs low.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit, type GitRunResult } from "../git/git";
import { copyGitIndex } from "../git/privateIndex";
import {
  findOwnWorktreeRecord,
  LaneFolderBusyError,
  moveLaneFolderAsideWhenReleased,
  removeLaneTrashInBackground,
  removeWorktreeDirectoryWithRecovery,
  removeWorktreeRecord,
  sweepLaneDeletingTrash,
} from "../lanes/laneFolderRemoval";
import { DELETING_TRASH_NAME } from "../shared/deletingTrash";
import { isPathInside, pathComparisonKey, pathsEqual } from "../shared/pathCompare";
import { writeTextAtomic } from "../shared/utils";
import { BRAND } from "../../../shared/brand";
import {
  decodedBase64ByteLength,
  isRemoteWorkLaneId,
  parseRemoteWorkHead,
  REMOTE_WORK_HEAD_GIT_ARGS,
  REMOTE_WORK_LANE_PREFIX,
  REMOTE_WORK_MAX_BUNDLE_PREREQUISITES,
  REMOTE_WORK_MAX_SYNC_BYTES,
  REMOTE_WORK_STATUS_GIT_ARGS,
  type RemoteWorkCopyHead,
} from "../../../shared/types/remoteWork";
import { GIT_NO_LAZY_FETCH_ENV } from "../git/gitReadEnv";
import { bundlePrerequisites, ensureBundleBase, refuseUnportablePaths, UnportableWorkError } from "../chat/handoffGitBundle";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { readGitOriginUrlFromConfigOrGit } from "../projects/recentProjectSummary";
import { gitRemoteIdentity } from "../github/githubSshAlias";
import { resolveDefaultAdeHome, resolveProjectAdeDir } from "../../../shared/adeDirNames";
import { findRemoteFolderCopyForLane, remoteFolderLaneState } from "./remoteWorkFolders";

/** What the calling chat sends with each command. */
export type RemoteWorkSource = {
  /** The chat's commit. Exists on origin, or arrives in `bundleBase64` when unpushed. */
  head: string;
  /** Remote branch that holds `head` (e.g. `ade/my-lane`), fetched when the commit is missing here. */
  fetchRef?: string | null;
  /** Unpushed commits ending at `head` as a single-head git bundle, base64. */
  bundleBase64?: string | null;
  /** The chat's uncommitted changes against `head` (untracked files included) as a binary git patch, base64. */
  patchBase64?: string | null;
  /** The chat's branch, for people reading the copy list. */
  branch?: string | null;
  /** The machine the chat runs on, for people reading the copy list. */
  machineName?: string | null;
};

export type RemoteWorkSyncMode =
  /** Reset the copy to the chat's commit and changes (default). */
  | "sync"
  /** Run in the copy as it is (a missing copy is still made first). */
  | "none"
  /** Reset even if the copy holds work nobody synced in. */
  | "discard";

export function isRemoteWorkSyncMode(value: unknown): value is RemoteWorkSyncMode {
  return value === "sync" || value === "none" || value === "discard";
}

export type RemoteWorkCopy = {
  /** Foreign caller session id (`remote:<device>:<chat>`) that owns the copy. */
  owner: string;
  path: string;
  head: string;
  branch: string | null;
  machineName: string | null;
  /** Tree id of the copy right after the last sync; null before the first. */
  syncedTree: string | null;
  createdAt: string;
  lastUsedAt: string;
};

/**
 * `prepareWithin`'s answer: the copy, ready; or `preparing` when a new copy
 * took longer than the wait, and is still being made in the background.
 */
export type RemoteWorkPrepareWithinResult = { prepared: RemoteWorkPrepareResult } | { preparing: true };

/**
 * `replacingApp`: a forced App Control relaunch, which stops the copy's running app before the sync.
 * `describeCopy`: a `--code as-is` call, whose answer says which commit the copy is on (`copyHead`).
 */
export type RemoteWorkPrepareOptions = { replacingApp?: boolean; describeCopy?: boolean };

export type RemoteWorkPrepareResult = {
  path: string;
  created: boolean;
  synced: boolean;
  /**
   * Files made in the copy here (untracked, not ignored, not written by a
   * sync: a generated `.xcodeproj`, a pushed file) that a sync kept in place
   * rather than refusing or deleting them. Empty for most calls.
   */
  keptFiles: string[];
  /** With `describeCopy`: the commit the copy is on; null when git could not read it. */
  copyHead?: RemoteWorkCopyHead | null;
  /**
   * Call once the command this copy was readied for has started (its shell is
   * registered) or, for a call that runs to the end, once it returns. Until
   * then the copy counts as busy.
   */
  done: () => void;
};

export class RemoteWorkError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** How the caller sees and ends the command that keeps a copy busy; a borrowed cloud computer answers only to `--machine cloud`. */
const SEE_AND_STOP_COMMAND = `\`${BRAND.CLI} terminal list\` shows it and \`${BRAND.CLI} terminal stop <id>\` ends it, each with the --machine of this command`;

/** Why a copy that could not go stays, for the codes a cleanup skips instead of failing. */
const COPY_KEPT_REASONS: Readonly<Record<string, string>> = {
  copy_busy: "a command still runs in it",
  copy_files_in_use: "a program still uses files in it",
};
const copyKeptReason = (error: unknown): string | null =>
  (error instanceof RemoteWorkError ? COPY_KEPT_REASONS[error.code] ?? null : null);

/** How long a delete waits on Windows for a program that just ended to let go of the copy. */
const COPY_RELEASE_WAIT_MS = 5_000;

/** A copy unused this long is deleted by the sweep. */
const REMOTE_WORK_IDLE_MS = 7 * 24 * 60 * 60_000;
/** Below this much free disk, older copies are deleted before a new one is made. */
const REMOTE_WORK_RECLAIM_FREE_BYTES = 20 * 1024 ** 3;
/**
 * Below this much free disk, no new copy is made. A copy is a worktree that
 * shares the main checkout's objects (ADE's own is about 300 MB), so this
 * leaves room for one plus a build.
 */
const REMOTE_WORK_MIN_FREE_BYTES = 5 * 1024 ** 3;
/**
 * The same floor on an ADE Cloud computer: a small one has a few GB free once
 * its lane is set up, and 5 GB refused every copy there. Its disk guard
 * watches the rest.
 */
const REMOTE_WORK_CLOUD_MIN_FREE_BYTES = 1.5 * 1024 ** 3;

const SHA = /^[0-9a-f]{40}$/i;
const REGISTRY_FILE = "copies.json";
const GIT_TIMEOUT_MS = 120_000;
const REMOTE_WORK_BUNDLE_FETCH_TIMEOUT_MS = 60_000;
const REMOTE_WORK_STALE_BUNDLE_MS = 60 * 60_000;
const WORK_COPY_CLEAN_PASSES = 5;

/**
 * In-flight bundle / no-hooks temp dir basenames under `<ADE_HOME>/remote-work/bundles/`.
 * Tracked at module level so opportunistic and hourly stale-bundle sweeps never delete
 * a directory owned by a `prepare()` running in the background after `prepareWithin` returned.
 */
const liveBundleDirs = new Set<string>();
const liveBundleTempRefs = new Set<string>();
const REMOTE_WORK_TEMP_REF_PREFIX = "refs/ade/remote-work/";

function remoteWorkBundlesRoot(adeHome: string): string {
  return path.join(adeHome, "remote-work", "bundles");
}

/**
 * Hardened git config prefix for untrusted bundle unpacks and throwaway work-copy
 * checkouts: points `core.hooksPath` at a per-operation empty directory (works on
 * Windows, macOS, and Linux — unlike `/dev/null` which breaks on Windows), disables
 * recursive submodules and fsmonitor, and forces fsck on transferred objects.
 */
function hardenedWorkCopyGitPrefix(emptyHooksDir: string): string[] {
  return [
    "-c", `core.hooksPath=${emptyHooksDir}`,
    "-c", "submodule.recurse=false",
    "-c", "fetch.recurseSubmodules=false",
    "-c", "core.fsmonitor=false",
    "-c", "transfer.fsckObjects=true",
    "-c", "fetch.fsckObjects=true",
  ];
}

function removeBundleDirSafe(dirPath: string, dirName: string, logger?: RemoteWorkLogger): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch (error) {
    logger?.warn("remote_work.bundle_dir_cleanup_failed", {
      path: dirPath,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    liveBundleDirs.delete(dirName);
  }
}

/**
 * Sweep stale temporary bundle / no-hooks directories older than 1 hour under
 * `<ADE_HOME>/remote-work/bundles/`. Skips live in-memory directories and never
 * follows symbolic links.
 */
export function sweepRemoteWorkBundles(
  adeHome: string = defaultAdeHome(),
  logger?: RemoteWorkLogger,
  nowMs: number = Date.now(),
): number {
  const dir = remoteWorkBundlesRoot(adeHome);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      logger?.warn("remote_work.stale_bundle_readdir_failed", {
        path: dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return 0;
  }
  const cutoff = nowMs - REMOTE_WORK_STALE_BUNDLE_MS;
  let removed = 0;
  for (const entry of entries) {
    if (liveBundleDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        logger?.warn("remote_work.stale_bundle_stat_failed", {
          path: full,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.mtimeMs >= cutoff) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      removed += 1;
    } catch (error) {
      logger?.warn("remote_work.stale_bundle_sweep_failed", {
        path: full,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return removed;
}
/**
 * At most this many files made in a copy are kept through a sync, and at most
 * this many characters of their names (each goes to `git clean` as one `-e`
 * argument; Windows caps a command line at 32,767). More than that counts as
 * work made there, which refuses the sync as before.
 */
const KEPT_FILES_MAX = 200;
const KEPT_FILES_MAX_CHARS = 16_000;
const FETCH_TIMEOUT_MS = 300_000;

/**
 * How long `prepareWithin` waits for a NEW work copy before it answers
 * "still being made". The first copy is a git fetch plus a worktree (minutes
 * on Windows), and the caller's machine gives a call 30 s by default; an
 * answer has to get back before that, or the caller only sees a timeout.
 */
const REMOTE_WORK_FIRST_COPY_WAIT_MS = 20_000;
/** A background make that failed keeps its error for the next call this long, then a call tries again. */
const FAILED_MAKE_RETENTION_MS = 10 * 60_000;

/**
 * A `git clean -e` pattern that matches exactly one path from the top of the
 * copy: anchored, with the characters gitignore reads specially escaped.
 */
function literalRootPattern(file: string): string {
  const escaped = file.replace(/[\\*?[]/g, (char) => `\\${char}`).replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
  return `/${escaped}`;
}

/** The first three of `files`, and how many more: "a, b, c and 4 more". */
function nameFew(files: readonly string[]): string {
  return files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${files.length - 3} more` : "");
}

function ownerHash(owner: string): string {
  return createHash("sha256").update(owner).digest("hex").slice(0, 12);
}

export function remoteWorkLaneIdFor(owner: string): string {
  return `${REMOTE_WORK_LANE_PREFIX}${ownerHash(owner)}`;
}

export { isRemoteWorkLaneId, REMOTE_WORK_LANE_PREFIX };

type Registry = { version: 1; copies: RemoteWorkCopy[] };

function copiesRootFor(projectRoot: string): string {
  return path.join(resolveProjectAdeDir(projectRoot), "remote-work");
}

function registryPathFor(projectRoot: string): string {
  return path.join(copiesRootFor(projectRoot), REGISTRY_FILE);
}

/**
 * A project's copies. A missing file is "none yet"; an unreadable one throws,
 * so nothing is deleted or rewritten on a guess. A copy's folder follows from
 * its owner and from where the project is now, not from the path in the file.
 */
function readRegistryAt(projectRoot: string): Registry {
  let text: string;
  try {
    text = fs.readFileSync(registryPathFor(projectRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { version: 1, copies: [] };
    throw new RemoteWorkError("registry_unreadable", `Could not read the list of chats' code copies in this project: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const parsed = JSON.parse(text) as Partial<Registry>;
    const copies = Array.isArray(parsed.copies) ? parsed.copies.filter(isCopy) : [];
    const root = copiesRootFor(projectRoot);
    return { version: 1, copies: copies.map((copy) => ({ ...copy, path: path.join(root, ownerHash(copy.owner)) })) };
  } catch (error) {
    throw new RemoteWorkError("registry_unreadable", `The list of chats' code copies in this project is damaged (${registryPathFor(projectRoot)}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Does a `remote-work-…` lane still have its work copy in the project at
 * `projectRoot`? For deciding whether to delete what the lane holds, so a
 * list that cannot be read is "unknown", never "gone".
 */
export function remoteWorkLaneState(projectRoot: string, laneId: string): "live" | "gone" | "unknown" {
  if (!isRemoteWorkLaneId(laneId)) return "gone";
  // A person's own folder from another machine (remoteWorkFolders.ts): kept per machine, not per project.
  // An unreadable copy record is "unknown", never "gone": gone frees the lane's simulator.
  const folder = remoteFolderLaneState(laneId);
  if (folder !== "absent") return folder;
  try {
    const copy = readRegistryAt(projectRoot).copies.find((entry) => remoteWorkLaneIdFor(entry.owner) === laneId);
    if (!copy) return "gone";
    // `statSync`, not `existsSync`: existsSync reads any error (EIO, EACCES)
    // as "absent", and "gone" lets a cleanup delete the lane's simulator.
    // Only a path that is confirmed missing is gone.
    fs.statSync(copy.path);
    return "live";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "gone";
    console.warn(`[remote_work] could not tell whether ${laneId}'s work copy is still there: ${error instanceof Error ? error.message : String(error)}`);
    return "unknown";
  }
}

/** The work copy a `remote-work-…` lane id names in this project, or null when it is gone or unreadable. */
export function findRemoteWorkCopyForLane(projectRoot: string, laneId: string): RemoteWorkCopy | null {
  if (!isRemoteWorkLaneId(laneId)) return null;
  try {
    return readRegistryAt(projectRoot).copies
      .find((copy) => remoteWorkLaneIdFor(copy.owner) === laneId && fs.existsSync(copy.path))
      // A person's own folder from another machine, whichever project here answered the call.
      ?? findRemoteFolderCopyForLane(laneId);
  } catch (error) {
    // Unreadable: say "gone" to the lane lookups, and say so in the log.
    console.warn(`[remote_work] ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * A `remote-work-…` lane as a lane lookup needs it (Mac Desktop, App
 * Control): the copy's folder, and a name for captions and status. Null for
 * any other lane id, or when the copy is gone.
 */
export function remoteWorkLaneSummary(projectRoot: string, laneId: string): { path: string; name: string } | null {
  const copy = findRemoteWorkCopyForLane(projectRoot, laneId);
  if (!copy) return null;
  const machine = copy.machineName?.trim();
  return { path: copy.path, name: machine ? `Code of a chat on ${machine}` : "Code of a chat on another machine" };
}

export type RemoteWorkLogger = {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
};

/**
 * What every service for one project shares, whoever made it: one lock per
 * copy, the copies whose command has not started yet, the newest way to
 * ask whether a shell still runs in a copy (from the project's runtime), the
 * device services that can say a copy's simulator or emulator is in use, and
 * who wants to hear that a copy is gone (the Android device service).
 */
type ProjectState = {
  locks: Map<string, Promise<unknown>>;
  starting: Map<string, number>;
  /**
   * New copies still being made after their call answered "preparing", by
   * owner. `head` is the commit the make was for; `failure` is set when it
   * failed, and kept for FAILED_MAKE_RETENTION_MS.
   */
  making: Map<string, BackgroundMake>;
  shellRunsIn: ((owner: string, ignoring: ReadonlySet<string>) => boolean) | null;
  /** Stops every shell the owner runs in this project (its chat ended). */
  stopShells: ((owner: string) => void) | null;
  deviceInUse: Set<(laneId: string) => boolean>;
  released: Set<(laneId: string) => void>;
  copyApps: Set<RemoteWorkCopyApp>;
};

/**
 * An app a service runs from a copy in a terminal of its own (App Control):
 * the terminal ids it runs in for the copy's lane id (`remote-work-…`), and
 * how to stop it, resolving once those terminals have ended.
 */
export type RemoteWorkCopyApp = {
  shells: (laneId: string) => readonly string[];
  stop: (laneId: string) => Promise<void>;
};
const projectStates = new Map<string, ProjectState>();

/** A new copy still being made after its call answered "preparing". */
type BackgroundMake = { done: Promise<void>; head: string; failure: unknown | null };

function projectStateFor(projectRoot: string): ProjectState {
  // Case-folded where the file system folds case, so the sweep and the runtime share one state.
  const key = pathComparisonKey(path.resolve(projectRoot));
  let state = projectStates.get(key);
  if (!state) {
    state = { locks: new Map(), starting: new Map(), making: new Map(), shellRunsIn: null, stopShells: null, deviceInUse: new Set(), released: new Set(), copyApps: new Set() };
    projectStates.set(key, state);
  }
  return state;
}

export type RemoteWorkCopyServiceOptions = {
  projectRoot: string;
  /** The ADE home holding the machine index; defaults to $ADE_HOME or ~/.ade. */
  adeHome?: string;
  logger?: RemoteWorkLogger;
  now?: () => number;
  /** Free bytes on the project's disk; null when unknown. */
  freeBytes?: () => number | null;
  /** Whether this is an ADE Cloud computer (`ADE_CLOUD_INSTANCE_ID`), whose smaller disk takes a lower floor. */
  isCloudComputer?: () => boolean;
};

function defaultFreeBytes(dir: string, logger?: RemoteWorkLogger): number | null {
  try {
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch (error) {
    logger?.warn("remote_work.free_bytes_unknown", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Which projects on this machine hold work copies, so one read finds them all. */
/** `rebuilt`: read back from ADE's project list because the file was damaged; never written. */
type MachineIndex = { version: 1; projects: Array<{ projectRoot: string }>; rebuilt?: true };

/** ADE's home on this machine: $ADE_HOME, else ~/.ade. */
export function defaultAdeHome(): string {
  const fromEnv = process.env.ADE_HOME?.trim();
  return path.resolve(fromEnv || resolveDefaultAdeHome(null));
}

function machineIndexPath(adeHome: string): string {
  return path.join(adeHome, "remote-work", "projects.json");
}

function readMachineIndex(adeHome: string, logger?: RemoteWorkLogger): MachineIndex {
  try {
    const parsed = JSON.parse(fs.readFileSync(machineIndexPath(adeHome), "utf8")) as Partial<MachineIndex>;
    const projects = Array.isArray(parsed.projects)
      ? parsed.projects.filter((entry): entry is MachineIndex["projects"][number] =>
        Boolean(entry) && typeof entry.projectRoot === "string")
      : [];
    return { version: 1, projects };
  } catch (error) {
    // Missing: no copies yet.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, projects: [] };
    // Damaged: rebuild it from ADE's project list, so the next write keeps
    // every project that holds copies, not just the one writing.
    logger?.warn("remote_work.index_unreadable", { error: error instanceof Error ? error.message : String(error) });
    return { version: 1, projects: projectsWithCopies(adeHome, logger), rebuilt: true };
  }
}

/** Every project ADE knows on this machine (`<ADE_HOME>/projects.json`) that has a work copy list. */
function projectsWithCopies(adeHome: string, logger?: RemoteWorkLogger): MachineIndex["projects"] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(adeHome, "projects.json"), "utf8")) as { projects?: Array<{ rootPath?: unknown }> };
    return (Array.isArray(parsed.projects) ? parsed.projects : [])
      .map((entry) => entry?.rootPath)
      .filter((root): root is string => typeof root === "string" && fs.existsSync(registryPathFor(root)))
      .map((root) => ({ projectRoot: path.resolve(root) }));
  } catch (error) {
    logger?.warn("remote_work.index_rebuild_failed", { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

function writeMachineIndexEntry(adeHome: string, projectRoot: string, present: boolean, logger?: RemoteWorkLogger): void {
  const index = readMachineIndex(adeHome, logger);
  const listed = index.projects.some((entry) => pathsEqual(entry.projectRoot, projectRoot));
  // A rebuilt index is written even when this project's entry is right: the file is still damaged.
  if (listed === present && !index.rebuilt) return;
  const next = present
    ? [...index.projects, { projectRoot: path.resolve(projectRoot) }]
    : index.projects.filter((entry) => !pathsEqual(entry.projectRoot, projectRoot));
  writeTextAtomic(machineIndexPath(adeHome), `${JSON.stringify({ version: 1, projects: next }, null, 2)}\n`);
}

/** Every work copy on this machine, across its projects, from the index. */
export function listMachineRemoteWorkCopies(
  adeHome: string = defaultAdeHome(),
  logger?: RemoteWorkLogger,
): Array<RemoteWorkCopy & { projectRoot: string }> {
  const rows: Array<RemoteWorkCopy & { projectRoot: string }> = [];
  for (const entry of readMachineIndex(adeHome, logger).projects) {
    try {
      for (const copy of readRegistryAt(entry.projectRoot).copies) rows.push({ ...copy, projectRoot: entry.projectRoot });
    } catch (error) {
      logger?.warn("remote_work.registry_unreadable", { projectRoot: entry.projectRoot, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return rows;
}

/**
 * `owner`'s work copies on this machine in every checkout of `projectRoot`'s
 * repository (matched by git origin), `projectRoot`'s own first. A machine
 * can hold two checkouts of one repository (`~/ADE` and a sandbox clone);
 * which one a `--machine` call lands in has changed between days, so a chat
 * can have a copy in each.
 */
export function remoteWorkCopiesInRepo(
  projectRoot: string,
  owner: string,
  adeHome: string = defaultAdeHome(),
  logger?: RemoteWorkLogger,
  /** Whether two normalized origins are one repository by the account's project list (a rename); absent: the address must match. */
  sameRepository?: (left: string, right: string) => boolean,
): Array<RemoteWorkCopy & { projectRoot: string }> {
  const origin = gitRemoteIdentity(readGitOriginUrlFromConfigOrGit(projectRoot));
  const mine = listMachineRemoteWorkCopies(adeHome, logger).filter((copy) => copy.owner === owner);
  const here = readRegistryAt(projectRoot).copies.filter((copy) => copy.owner === owner).map((copy) => ({ ...copy, projectRoot }));
  const elsewhere = mine.filter((copy) => {
    if (pathsEqual(copy.projectRoot, projectRoot) || origin == null) return false;
    const theirs = gitRemoteIdentity(readGitOriginUrlFromConfigOrGit(copy.projectRoot));
    return theirs != null && (theirs === origin || sameRepository?.(theirs, origin) === true);
  });
  return [...here, ...elsewhere];
}

/**
 * Whether a work copy's worktree link is whole, from the files alone (no git
 * process: this runs before every tap and screenshot). A worktree's `.git` is
 * a file naming its folder in the main repository; with either gone, git run
 * in the copy finds the main checkout around it instead.
 */
function worktreeLinkIntact(copyPath: string): boolean {
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(copyPath, ".git"), "utf8"));
    if (!pointer) return false;
    return fs.existsSync(path.join(path.resolve(copyPath, pointer[1]!), "HEAD"));
  } catch {
    return false;
  }
}

export function createRemoteWorkCopyService(options: RemoteWorkCopyServiceOptions) {
  const { projectRoot, logger } = options;
  const trashLogger: RemoteWorkLogger = logger ?? { info() {}, warn() {} };
  const now = options.now ?? (() => Date.now());
  const freeBytes = options.freeBytes ?? (() => defaultFreeBytes(projectRoot, logger));
  const minFreeBytes = (options.isCloudComputer ?? isAdeCloudComputer)() ? REMOTE_WORK_CLOUD_MIN_FREE_BYTES : REMOTE_WORK_MIN_FREE_BYTES;
  const adeHome = options.adeHome ?? defaultAdeHome();
  const root = copiesRootFor(projectRoot);
  const state = projectStateFor(projectRoot);

  const readRegistry = (): Registry => readRegistryAt(projectRoot);
  /** The hourly sweep reads only listed projects: one stays listed while it has a copy, or files of a deleted one. */
  const listOnMachine = (registry: Registry): void => {
    try {
      const present = registry.copies.length > 0
        || (fs.existsSync(root) && fs.readdirSync(root).some((name) => DELETING_TRASH_NAME.test(name)));
      writeMachineIndexEntry(adeHome, projectRoot, present, logger);
    } catch (error) {
      logger?.warn("remote_work.index_write_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  const writeRegistry = (registry: Registry): void => {
    writeTextAtomic(registryPathFor(projectRoot), `${JSON.stringify(registry, null, 2)}\n`);
    listOnMachine(registry);
  };
  const updateCopy = (owner: string, update: (copy: RemoteWorkCopy | null) => RemoteWorkCopy | null): void => {
    const registry = readRegistry();
    const rest = registry.copies.filter((copy) => copy.owner !== owner);
    const next = update(registry.copies.find((copy) => copy.owner === owner) ?? null);
    writeRegistry({ version: 1, copies: next ? [...rest, next] : rest });
  };

  const withLock = async <T>(owner: string, run: () => Promise<T>): Promise<T> => {
    const previous = state.locks.get(owner) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(run);
    state.locks.set(owner, current);
    try {
      return await current;
    } finally {
      if (state.locks.get(owner) === current) state.locks.delete(owner);
    }
  };

  const inUse = (owner: string, ignoring?: ReadonlySet<string>): boolean => isRemoteWorkCopyInUse(projectRoot, owner, ignoring);
  const drivesDevice = (owner: string): boolean => remoteWorkCopyDrivesDevice(projectRoot, owner);

  /** The terminals the copy's own apps (App Control) run in. An answer that cannot be read names none, so the copy stays busy. */
  const copyAppShells = (owner: string): Set<string> => {
    const laneId = remoteWorkLaneIdFor(owner);
    const shells = new Set<string>();
    for (const app of state.copyApps) {
      try {
        for (const id of app.shells(laneId)) shells.add(id);
      } catch (error) {
        logger?.warn("remote_work.copy_app_read_failed", { owner, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return shells;
  };

  /**
   * Stops the copy's own apps so the copy can be removed or synced, then
   * checks again: a shell still running (the app would not end, or another
   * command started) refuses as before.
   */
  const stopCopyApps = async (owner: string, busy: () => RemoteWorkError): Promise<void> => {
    const laneId = remoteWorkLaneIdFor(owner);
    for (const app of state.copyApps) {
      await app.stop(laneId).catch((error: unknown) => {
        logger?.warn("remote_work.copy_app_stop_failed", { owner, error: error instanceof Error ? error.message : String(error) });
      });
    }
    logger?.info("remote_work.stopped_copy_app", { owner });
    if (inUse(owner)) throw busy();
  };

  const markStarting = (owner: string): (() => void) => {
    state.starting.set(owner, (state.starting.get(owner) ?? 0) + 1);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      const left = (state.starting.get(owner) ?? 1) - 1;
      if (left > 0) state.starting.set(owner, left);
      else state.starting.delete(owner);
    };
  };

  const git = (args: string[], cwd: string, extra: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<GitRunResult> =>
    runGit(args, { cwd, timeoutMs: extra.timeoutMs ?? GIT_TIMEOUT_MS, ...(extra.env ? { env: extra.env } : {}) });

  const gitOrThrow = async (args: string[], cwd: string, failure: string, extra?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<string> => {
    const result = await git(args, cwd, extra);
    if (result.exitCode !== 0 || result.timedOut) {
      const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ");
      throw new RemoteWorkError("git_failed", `${failure}${detail ? `: ${detail}` : ""}`);
    }
    // `-z` lists print names verbatim: trimming would drop a leading space from the first one.
    return args.includes("-z") ? result.stdout : result.stdout.trim();
  };

  const hasCommit = async (sha: string): Promise<boolean> =>
    (await git(["cat-file", "-e", `${sha}^{commit}`], projectRoot)).exitCode === 0;

  type PrepareOpContext = {
    gitPrefix: () => string[];
    bundleDir: () => string;
    trackTempRef: (ref: string) => void;
    cleanup: () => Promise<void>;
  };

  /**
   * Per-`prepare()` temp state: empty `no-hooks` dir, optional incoming git bundle,
   * and any DAEX-owned temp ref keeping imported objects pinned until detached
   * checkout / worktree add completes. Always owned inside `prepare()`'s own
   * `try/finally` so background `prepareWithin` work never loses its temp dir.
   */
  const createPrepareOpContext = (): PrepareOpContext => {
    let dirName: string | null = null;
    let dirPath: string | null = null;
    let hooksDir: string | null = null;
    const tempRefs: string[] = [];

    const ensureDir = (): string => {
      if (dirPath) return dirPath;
      // Opportunistically sweep abandoned bundle dirs (> 1h old, skipping live ones).
      sweepRemoteWorkBundles(adeHome, logger, now());
      const bundlesDir = remoteWorkBundlesRoot(adeHome);
      fs.mkdirSync(bundlesDir, { recursive: true });
      dirName = `op-${randomUUID()}`;
      dirPath = path.join(bundlesDir, dirName);
      liveBundleDirs.add(dirName);
      try {
        fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      } catch (error) {
        liveBundleDirs.delete(dirName);
        dirName = null;
        dirPath = null;
        throw error;
      }
      return dirPath;
    };

    return {
      bundleDir: ensureDir,
      gitPrefix: (): string[] => {
        if (!hooksDir) {
          hooksDir = path.join(ensureDir(), "no-hooks");
          fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
        }
        return hardenedWorkCopyGitPrefix(hooksDir);
      },
      trackTempRef: (ref: string) => {
        tempRefs.push(ref);
        liveBundleTempRefs.add(ref);
      },
      cleanup: async () => {
        const prefix = hooksDir ? hardenedWorkCopyGitPrefix(hooksDir) : [];
        for (const ref of tempRefs) {
          try {
            let deleted = false;
            let lastDetail = "";
            for (let attempt = 0; attempt < 3; attempt += 1) {
              const res = await git([...prefix, "update-ref", "-d", ref], projectRoot, { timeoutMs: 15_000 });
              if (res.exitCode === 0 && !res.timedOut) {
                deleted = true;
                break;
              }
              lastDetail = res.timedOut ? "timed out" : (res.stderr || res.stdout).trim() || `exit ${res.exitCode}`;
              if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100));
            }
            if (!deleted) {
              logger?.warn("remote_work.temp_ref_cleanup_failed", { ref, error: lastDetail });
            }
          } catch (error) {
            logger?.warn("remote_work.temp_ref_cleanup_failed", {
              ref,
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            liveBundleTempRefs.delete(ref);
          }
        }
        if (dirPath && dirName) {
          removeBundleDirSafe(dirPath, dirName, logger);
        }
      },
    };
  };

  /**
   * Ensure `source.head` exists in `projectRoot`'s object store:
   * - fast path: already present locally;
   * - unpushed bundle path: strictly verify `# v2/v3 git bundle` header, single
   *   `(source.head, "HEAD")` head, `<= 200` prerequisites, base commits via
   *   `ensureBundleBase`, hardened `fetch --no-tags` into a DAEX-owned temp ref
   *   (pinned until checkout finishes), and `refuseUnportablePaths`;
   * - origin fallback: fetch `fetchRef` / `origin` / `source.head`.
   */
  const ensureCommit = async (
    owner: string,
    source: RemoteWorkSource,
    bundle: Buffer | null,
    op: PrepareOpContext,
  ): Promise<void> => {
    if (await hasCommit(source.head)) return;
    if (bundle && bundle.length > 0) {
      await makeRoomForCopy(owner);
      const headerProbe = bundle.subarray(0, 18).toString("utf8");
      if (!headerProbe.startsWith("# v2 git bundle\n") && !headerProbe.startsWith("# v3 git bundle\n")) {
        throw new RemoteWorkError("invalid_bundle", "The unpushed commit bundle has an invalid Git bundle header.");
      }
      const prereqs = bundlePrerequisites(bundle);
      if (prereqs.length > REMOTE_WORK_MAX_BUNDLE_PREREQUISITES) {
        throw new RemoteWorkError(
          "invalid_bundle",
          `The unpushed commit bundle has too many base commits (${prereqs.length}, max ${REMOTE_WORK_MAX_BUNDLE_PREREQUISITES}). Push your branch first, then try again.`,
        );
      }
      const bundlePath = path.join(op.bundleDir(), "source.bundle");
      fs.writeFileSync(bundlePath, bundle, { mode: 0o600 });
      const prefix = op.gitPrefix();
      const heads = await git([...prefix, "bundle", "list-heads", bundlePath], projectRoot, {
        timeoutMs: 15_000,
        env: { ...process.env, ...GIT_NO_LAZY_FETCH_ENV },
      });
      if (heads.exitCode !== 0 || heads.timedOut) {
        throw new RemoteWorkError("invalid_bundle", "Could not read the unpushed commit bundle heads.");
      }
      const headLines = heads.stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const headMatch = headLines.length === 1 ? /^([0-9a-f]{40})\s+HEAD$/i.exec(headLines[0]!) : null;
      if (!headMatch || headMatch[1]!.toLowerCase() !== source.head.toLowerCase()) {
        throw new RemoteWorkError("invalid_bundle", "The unpushed commit bundle must contain exactly one HEAD matching the requested commit.");
      }
      const baseOk = await ensureBundleBase({
        cwd: projectRoot,
        bundlePath,
        content: bundle,
        gitPrefix: prefix,
      });
      if (!baseOk) {
        throw new RemoteWorkError(
          "bundle_base_missing",
          `This machine is missing the base commits needed to unpack unpushed commit ${source.head.slice(0, 12)}. `
          + "Run git push -u origin HEAD in your checkout, then run the same command again.",
        );
      }
      const tempRef = `${REMOTE_WORK_TEMP_REF_PREFIX}${randomUUID()}`;
      op.trackTempRef(tempRef);
      // Opportunistically sweep abandoned temp refs left behind by a prior crash.
      const existingRefs = await git([...prefix, "for-each-ref", "--format=%(refname)", REMOTE_WORK_TEMP_REF_PREFIX], projectRoot, { timeoutMs: 10_000 });
      if (existingRefs.exitCode === 0 && !existingRefs.timedOut) {
        for (const staleRef of existingRefs.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
          if (liveBundleTempRefs.has(staleRef)) continue;
          const del = await git([...prefix, "update-ref", "-d", staleRef], projectRoot, { timeoutMs: 10_000 });
          if (del.exitCode !== 0 || del.timedOut) {
            logger?.warn("remote_work.abandoned_temp_ref_cleanup_failed", {
              ref: staleRef,
              error: del.timedOut ? "timed out" : (del.stderr || del.stdout).trim(),
            });
          }
        }
      }
      const fetched = await git(
        [...prefix, "fetch", "--no-tags", "--", bundlePath, `HEAD:${tempRef}`],
        projectRoot,
        {
          timeoutMs: REMOTE_WORK_BUNDLE_FETCH_TIMEOUT_MS,
          env: { ...process.env, ...GIT_NO_LAZY_FETCH_ENV },
        },
      );
      if (fetched.exitCode !== 0 || fetched.timedOut) {
        const detail = (fetched.stderr || fetched.stdout).trim().split("\n").slice(-3).join(" ");
        throw new RemoteWorkError("git_failed", `Could not unpack your unpushed commits${detail ? `: ${detail}` : ""}`);
      }
      const verified = await git(["rev-parse", "--verify", "--quiet", `${tempRef}^{commit}`], projectRoot, { timeoutMs: 15_000 });
      if (verified.exitCode !== 0 || verified.stdout.trim().toLowerCase() !== source.head.toLowerCase()) {
        throw new RemoteWorkError("invalid_bundle", "The unpacked bundle commit did not match the requested commit.");
      }
      try {
        await refuseUnportablePaths(projectRoot, source.head, null, prereqs.length > 0 ? prereqs : undefined);
      } catch (error) {
        if (error instanceof UnportableWorkError) {
          throw new RemoteWorkError("invalid_bundle", error.message);
        }
        throw error;
      }
      logger?.info("remote_work.bundle_imported", { owner, head: source.head, bytes: bundle.length });
      return;
    }
    const ref = source.fetchRef?.trim();
    const fetchArgs = ref && /^[A-Za-z0-9._/-]+$/.test(ref) && !ref.startsWith("-") && !ref.includes("..")
      ? ["fetch", "--no-tags", "origin", "--", ref]
      : ["fetch", "--no-tags", "origin"];
    await git(fetchArgs, projectRoot, { timeoutMs: FETCH_TIMEOUT_MS });
    if (await hasCommit(source.head)) return;
    // Some hosts serve a reachable commit by id even when no branch was named.
    await git(["fetch", "--no-tags", "origin", "--", source.head], projectRoot, { timeoutMs: FETCH_TIMEOUT_MS });
    if (await hasCommit(source.head)) return;
    throw new RemoteWorkError(
      "commit_not_on_origin",
      `Commit ${source.head.slice(0, 12)} is not on origin, so this machine cannot check it out. `
      + "Shells, devices and builds of this chat here, a new empty device too, belong to a copy of your code at that commit. "
      + "In your own checkout, run git push -u origin HEAD, then run the same command again. "
      + "With daex apple, add --lane <lane> to use a lane of the --machine computer instead.",
    );
  };

  /**
   * The tree id of everything in the copy that git would commit with
   * `git add -A`, without touching the copy's own index: a copy of the index
   * keeps the stat cache, so only changed files are hashed.
   */
  const workingTree = async (copyPath: string, leaveOut: readonly string[] = []): Promise<string> => {
    const indexPath = await gitOrThrow(["rev-parse", "--path-format=absolute", "--git-path", "index"], copyPath, "Could not find the index of your code there");
    const tempIndex = path.join(os.tmpdir(), `ade-remote-work-index-${randomUUID()}`);
    const pathspecFile = leaveOut.length ? path.join(os.tmpdir(), `ade-remote-work-paths-${randomUUID()}`) : null;
    try {
      try {
        copyGitIndex(indexPath, tempIndex);
      } catch {
        // No index yet: git builds one from scratch.
      }
      const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
      await gitOrThrow(["-c", "core.sparseCheckout=false", "add", "-A"], copyPath, "Could not read your code there", { env });
      if (pathspecFile) {
        // Files a sync kept in place (made here) are not what it wrote: left
        // out, the next sync still finds them made here and keeps them again.
        fs.writeFileSync(pathspecFile, `${leaveOut.join("\0")}\0`);
        await gitOrThrow(
          ["rm", "--cached", "-q", "--ignore-unmatch", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"],
          copyPath,
          "Could not read your code there",
          { env: { ...env, GIT_LITERAL_PATHSPECS: "1" } },
        );
      }
      return await gitOrThrow(["write-tree"], copyPath, "Could not read your code there", { env });
    } finally {
      fs.rmSync(tempIndex, { force: true });
      if (pathspecFile) fs.rmSync(pathspecFile, { force: true });
    }
  };

  /**
   * Files made in the copy here since its last sync that a sync can keep in
   * place: untracked and not ignored (`git add -A` would take them, so they
   * count as changes), and not written by that sync (not in `syncedTree`):
   * a generated `.xcodeproj`, a file `ade files push` put there. A file the
   * sync wrote and someone changed here is not one of them: that is a change
   * to the chat's own file, and still refuses the sync. Empty for a copy never
   * synced here (adopted), and when there are too many to keep.
   */
  const filesMadeHere = async (copy: RemoteWorkCopy): Promise<string[]> => {
    if (!copy.syncedTree) return [];
    const split = (text: string): string[] => text.split("\0").filter(Boolean);
    const untracked = split(await gitOrThrow(["ls-files", "--others", "--exclude-standard", "-z"], copy.path, "Could not read your code there"));
    if (!untracked.length) return [];
    const synced = new Set(split(await gitOrThrow(["ls-tree", "-r", "--name-only", "-z", copy.syncedTree], copy.path, "Could not read your code there")));
    const made = untracked.filter((file) => !synced.has(file));
    const chars = made.reduce((total, file) => total + file.length + 4, 0);
    if (made.length > KEPT_FILES_MAX || chars > KEPT_FILES_MAX_CHARS) {
      logger?.info("remote_work.too_many_files_made_here", { owner: copy.owner, count: made.length });
      return [];
    }
    return made;
  };

  /** The paths a patch file creates (`create mode` lines), or null when git cannot read it. */
  const patchCreatedPaths = async (copyPath: string, patchFile: string): Promise<string[] | null> => {
    // `-z` prints names as they are (unquoted), one `create mode` line each.
    const summary = await git(["apply", "--summary", "-z", "--", patchFile], copyPath);
    if (summary.exitCode !== 0) return null; // `git apply` itself reports a bad patch next.
    const created: string[] = [];
    for (const line of summary.stdout.split("\n")) {
      const match = /^ create mode \d{6} (.+)$/.exec(line);
      if (match) created.push(match[1]!);
    }
    return created;
  };

  /**
   * Files made here that the sync would overwrite: the chat's commit tracks
   * the same path (or a folder or file in its way), or its patch creates it.
   * Checked before the sync touches anything, so such a file is never lost.
   */
  const keptFilesInTheWay = async (copyPath: string, head: string, patchFile: string | null, kept: readonly string[]): Promise<string[]> => {
    // Compared as the disk does: case-folded where it folds case (macOS, Windows).
    const key = process.platform === "darwin" || process.platform === "win32"
      ? (file: string) => file.toLowerCase()
      : (file: string) => file;
    // Every file the sync writes: the commit's, then the patch's new ones.
    const incoming = new Set(
      (await gitOrThrow(["ls-tree", "-r", "--name-only", "-z", head], copyPath, "Could not read the chat's commit"))
        .split("\0").filter(Boolean).map(key),
    );
    for (const file of patchFile ? (await patchCreatedPaths(copyPath, patchFile)) ?? [] : []) incoming.add(key(file));
    const parents = (file: string): string[] => {
      const folders: string[] = [];
      for (let slash = file.indexOf("/"); slash > 0; slash = file.indexOf("/", slash + 1)) folders.push(file.slice(0, slash));
      return folders;
    };
    const incomingFolders = new Set([...incoming].flatMap(parents));
    // The same path, a folder where the file is, or a file where its folder is.
    return kept.filter((file) => {
      const own = key(file);
      return incoming.has(own) || incomingFolders.has(own) || parents(own).some((folder) => incoming.has(folder));
    });
  };

  /**
   * Why a sync would lose work in this copy, or null when it would not. Work
   * that reached origin is safe; work nobody synced in and nobody pushed is not.
   */
  const unsyncedWork = async (copy: RemoteWorkCopy, keptInPlace: ReadonlySet<string> = new Set()): Promise<string | null> => {
    const head = await gitOrThrow(["rev-parse", "HEAD"], copy.path, "Could not read your code there");
    // An adopted copy (never synced here) may hold commits made before it was lost from the list.
    if (copy.syncedTree === null || head.toLowerCase() !== copy.head.toLowerCase()) {
      const remotes = await git(["branch", "-r", "--contains", "HEAD"], copy.path);
      if (remotes.exitCode !== 0 || !remotes.stdout.trim()) {
        return "it has commits that are not pushed";
      }
    }
    // A file is at risk only if it differs from what the last sync wrote AND
    // from the commit checked out now: a file the sync wrote, or one committed
    // (and so pushed, above) there, is safe to reset.
    const current = await workingTree(copy.path);
    const committed = await gitOrThrow(["rev-parse", "HEAD^{tree}"], copy.path, "Could not read your code there");
    const changedPaths = async (from: string): Promise<Set<string>> => new Set(
      (await gitOrThrow(["diff", "--name-only", "-z", from, current], copy.path, "Could not read your code there"))
        .split("\0").filter(Boolean),
    );
    const sinceCommit = await changedPaths(committed);
    // A file made here that the sync keeps in place (`filesMadeHere`) loses nothing.
    const atRisk = (copy.syncedTree
      ? [...(await changedPaths(copy.syncedTree))].filter((file) => sinceCommit.has(file))
      : [...sinceCommit]).filter((file) => !keptInPlace.has(file));
    if (atRisk.length) {
      return `it has changes made there that are not committed and pushed (${nameFew(atRisk)})`;
    }
    return null;
  };

  /**
   * Reset the copy to the chat's commit and changes. `keep` are files made
   * here (`filesMadeHere`) that stay as they are: refused first if the sync
   * would write over one, then left out of `git clean` and of the tree
   * recorded as synced.
   */
  const syncCopy = async (
    copyPath: string,
    source: RemoteWorkSource,
    patch: Buffer | null,
    op: PrepareOpContext,
    keep: readonly string[] = [],
  ): Promise<string> => {
    // A file, not a string on stdin: the patch is bytes, and a text file in
    // another encoding must arrive as it was.
    const patchFile = patch && patch.length > 0 ? path.join(os.tmpdir(), `ade-remote-work-patch-${randomUUID()}.patch`) : null;
    try {
      if (patchFile) fs.writeFileSync(patchFile, patch!);
      if (keep.length) {
        const inTheWay = await keptFilesInTheWay(copyPath, source.head, patchFile, keep);
        if (inTheWay.length) {
          throw new RemoteWorkError(
            "copy_has_unsynced_work",
            `Your code there was not synced because files made there (${nameFew(inTheWay)}) would be overwritten by your own `
            + "files of the same name. Pass --code as-is to use the copy as it is, or --code fresh to throw them away.",
          );
        }
      }
      // A work copy is ADE's own throwaway: the project's checkout hooks are not for it.
      await gitOrThrow([...op.gitPrefix(), "checkout", "--force", "--detach", source.head], copyPath, "Could not check out the chat's commit");
      // No -x: ignored files (installed deps, build output) survive between runs.
      // Files made here are kept the same way: as patterns that match only them.
      const keepPatterns = keep.flatMap((file) => ["-e", literalRootPattern(file)]);
      // Removing a `.gitignore` can uncover files it was hiding, so go until clean.
      for (let pass = 0; pass < WORK_COPY_CLEAN_PASSES; pass += 1) {
        const removed = await gitOrThrow(["clean", "-fd", ...keepPatterns], copyPath, "Could not clean your code there");
        if (!removed.trim()) break;
      }
      if (patchFile) {
        await removeIgnoredLeftoversThePatchCreates(copyPath, patchFile);
        await gitOrThrow(["apply", "--binary", "--whitespace=nowarn", "--", patchFile], copyPath, "Could not apply the chat's uncommitted changes");
      }
    } finally {
      if (patchFile) fs.rmSync(patchFile, { force: true });
    }
    if (keep.length) logger?.info("remote_work.kept_files_made_here", { count: keep.length });
    return await workingTree(copyPath, keep);
  };

  /**
   * A file the chat's patch creates (untracked on the chat's machine) can be
   * ignored HERE, by this machine's global excludes or `.git/info/exclude`.
   * `clean -fd` keeps ignored files, so the copy of it from the last sync is
   * still there and `git apply` refuses it ("already exists in working
   * directory"). Only the patch's own new files are removed, and only plain
   * files or links that resolve inside the copy; ignored build output
   * elsewhere stays (no `clean -x`).
   */
  const removeIgnoredLeftoversThePatchCreates = async (copyPath: string, patchFile: string): Promise<void> => {
    const created = await patchCreatedPaths(copyPath, patchFile);
    if (!created) return; // `git apply` itself reports a bad patch next.
    const root = fs.realpathSync(copyPath);
    // Strictly inside: the copy itself is never a leftover to remove.
    const inside = (candidate: string): boolean => !pathsEqual(candidate, root) && isPathInside(candidate, root);
    for (const relative of created) {
      const target = path.resolve(root, relative);
      if (!inside(target)) {
        logger?.warn("remote_work.patch_path_outside_copy", { path: relative });
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(target);
      } catch {
        continue; // Not there: nothing in the way.
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) continue;
      // A linked parent folder could point outside the copy.
      let parent: string;
      try {
        parent = fs.realpathSync(path.dirname(target));
      } catch {
        continue;
      }
      if (!pathsEqual(parent, root) && !inside(parent)) {
        logger?.warn("remote_work.patch_path_outside_copy", { path: relative });
        continue;
      }
      fs.rmSync(path.join(parent, path.basename(target)), { force: true });
      logger?.info("remote_work.removed_ignored_leftover", { path: relative });
    }
  };

  /**
   * Git's record of a copy whose folder is gone, and of no other worktree:
   * `git worktree prune` would also drop a lane whose folder is only missing
   * right now (one on an unplugged drive), and the lane list then drops that lane.
   */
  const dropCopyRecord = (copyPath: string): Promise<GitRunResult> =>
    git(["worktree", "remove", "--force", "--force", copyPath], projectRoot);

  /**
   * Take a copy out of its place, and answer where its files wait for their
   * delete. A rename, never `git worktree remove`: Windows refuses to rename a
   * folder a program still uses, so nothing is half deleted, and Git for
   * Windows follows a junction in the copy (a linked `node_modules`) and
   * empties the folder behind it.
   */
  const moveCopyAside = async (copyPath: string): Promise<string> => {
    try {
      const record = findOwnWorktreeRecord(copyPath, projectRoot);
      const recordedFolder = (): string | null => {
        try {
          return record && fs.readFileSync(path.join(record, "gitdir"), "utf8");
        } catch {
          return null;
        }
      };
      const recorded = recordedFolder();
      const trashPath = await moveLaneFolderAsideWhenReleased(copyPath, { waitMs: process.platform === "win32" ? COPY_RELEASE_WAIT_MS : 0 });
      await dropCopyRecord(copyPath);
      // Git could not: a record that stays would name a folder that is gone. Git
      // reuses the name, so a worktree made meanwhile can own the record by now.
      const stillThisCopys = record && recorded && recordedFolder() === recorded && !fs.existsSync(copyPath);
      const recordKept = stillThisCopys ? await removeWorktreeRecord(record) : null;
      if (recordKept) logger?.warn("remote_work.git_record_kept", { path: copyPath, error: recordKept });
      return trashPath;
    } catch (error) {
      if (!(error instanceof LaneFolderBusyError)) throw error;
      throw new RemoteWorkError(
        "copy_files_in_use",
        `A program still uses files in your code there, so nothing was deleted. Close it, then try again: ${copyPath}`,
      );
    }
  };

  const deleteMovedCopy = async (trashPath: string): Promise<void> => {
    try {
      await removeWorktreeDirectoryWithRecovery(trashPath);
    } catch (error) {
      logger?.warn("remote_work.delete_left_files", { path: trashPath, error: error instanceof Error ? error.message : String(error) });
      throw new RemoteWorkError(
        "copy_left_files",
        `Your code there is gone, but some of its files could not be deleted yet: ${error instanceof Error ? error.message : String(error)}. `
        + `${BRAND.NAME} tries again within the hour. They are in ${trashPath}`,
      );
    }
  };

  /** The folder a copy for `owner` lives in, whether or not it exists. */
  const pathFor = (owner: string): string => path.join(root, ownerHash(owner));
  const get = (owner: string): RemoteWorkCopy | null =>
    readRegistry().copies.find((copy) => copy.owner === owner) ?? null;
  /** Where the owner's code is, or would be: a folder the list lost is still named right. */
  const locate = (owner: string): string => get(owner)?.path ?? pathFor(owner);

  const busyError = (): RemoteWorkError => new RemoteWorkError(
    "copy_busy",
    `A command still runs in your code there. Wait for it to end, or stop it: ${SEE_AND_STOP_COMMAND}.`,
  );

  /**
   * Delete the copy for `owner`. True when one existed. Refused while it is in
   * use. With `keepUnsynced` (the automatic cleanups that run on a guess, and
   * the tools pane's Clean up), a copy holding work nobody pushed is kept:
   * false, and `onKeptUnsynced` hears why. With `keepDeviceInUse`
   * (the idle and low-disk cleanups), so is a copy whose simulator or
   * emulator is booted, streaming or claimed: a chat can drive a device for
   * days without a shell. A person's delete, or the chat being gone, still
   * releases the copy and with it the device. Those removals also stop the
   * copy's own app (App Control) first, rather than refusing for its
   * terminal; any other running shell still refuses.
   */
  const release = async (
    owner: string,
    releaseOptions: {
      keepUnsynced?: boolean;
      keepDeviceInUse?: boolean;
      onlyIfUnusedBefore?: number;
      onKeptUnsynced?: (reason: string) => void;
      /**
       * Its chat ended: a copy kept for unpushed work still gives back what it
       * drove (its app, simulator, emulator, screen). Only its files stay.
       */
      releaseDevicesWhenKept?: boolean;
    } = {},
  ): Promise<boolean> =>
    await withLock(owner, async () => {
      const appShells = releaseOptions.keepDeviceInUse ? new Set<string>() : copyAppShells(owner);
      if (inUse(owner, appShells)) throw busyError();
      if (releaseOptions.keepDeviceInUse && drivesDevice(owner)) {
        logger?.info("remote_work.kept_device_in_use", { owner });
        return false;
      }
      const copy = get(owner);
      // Re-read in the lock: a command may have used the copy since the sweep chose it.
      if (copy && releaseOptions.onlyIfUnusedBefore != null && Date.parse(copy.lastUsedAt) >= releaseOptions.onlyIfUnusedBefore) {
        return false;
      }
      const copyPath = copy?.path ?? pathFor(owner);
      if (copy && releaseOptions.keepUnsynced && fs.existsSync(copyPath)) {
        const reason = await unsyncedWork(copy).catch((error: unknown) => {
          logger?.warn("remote_work.unsynced_check_failed", { owner, error: error instanceof Error ? error.message : String(error) });
          return "its state could not be read";
        });
        if (reason) {
          logger?.info("remote_work.kept_unsynced", { owner, reason });
          releaseOptions.onKeptUnsynced?.(reason);
          if (releaseOptions.releaseDevicesWhenKept) {
            if (appShells.size) await stopCopyApps(owner, busyError);
            notifyCopyReleased(projectRoot, owner, logger);
          }
          return false;
        }
      }
      if (appShells.size) await stopCopyApps(owner, busyError);
      const existed = Boolean(copy) || fs.existsSync(copyPath);
      const trashPath = fs.existsSync(copyPath) ? await moveCopyAside(copyPath) : null;
      updateCopy(owner, () => null);
      if (existed) {
        logger?.info("remote_work.released", { owner });
        notifyCopyReleased(projectRoot, owner, logger);
      }
      if (trashPath) {
        await deleteMovedCopy(trashPath);
        listOnMachine(readRegistry());
      }
      return existed;
    });

  /** Release, but a copy that is busy now is skipped rather than an error. */
  const releaseIfIdle = async (owner: string, releaseOptions: Parameters<typeof release>[1] = {}): Promise<boolean> => {
    try {
      return await release(owner, releaseOptions);
    } catch (error) {
      if (copyKeptReason(error)) return false;
      // The copy is gone; the sweep finishes its files.
      if (error instanceof RemoteWorkError && error.code === "copy_left_files") return true;
      throw error;
    }
  };

  /** A low disk deletes other chats' idle copies, oldest first, before refusing. */
  const makeRoomForCopy = async (owner: string): Promise<void> => {
    let free = freeBytes();
    if (free == null || free >= REMOTE_WORK_RECLAIM_FREE_BYTES) return;
    // A copy another call holds is skipped, never waited for: two prepares
    // freeing each other's copies would wait on each other's locks.
    const oldestFirst = readRegistry().copies
      .filter((copy) => copy.owner !== owner && !state.locks.has(copy.owner))
      .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt));
    for (const copy of oldestFirst) {
      await releaseIfIdle(copy.owner, { keepUnsynced: true, keepDeviceInUse: true });
      free = freeBytes();
      if (free == null || free >= REMOTE_WORK_RECLAIM_FREE_BYTES) return;
    }
    if (free != null && free < minFreeBytes) {
      throw new RemoteWorkError(
        "disk_full",
        `This machine has ${Math.floor(free / 1024 ** 3)} GB free, too little for a new copy of your code. Free some disk there or use another machine.`,
      );
    }
  };

  /**
   * Whether git, run in the copy, works on the copy itself. Copies live inside
   * the main checkout (`.ade/remote-work/…`), so a copy whose worktree link
   * broke (its `.git` file gone, or its registration pruned) silently resolves
   * to the MAIN checkout: the sync's `checkout --force` and `clean` would then
   * rewrite the person's own working tree. Read from the files alone (this
   * runs before every tap and screenshot), so git is spawned only for a link
   * that is already broken: `git worktree repair` once, then read again.
   */
  const copyLinked = async (copyPath: string): Promise<boolean> => {
    if (worktreeLinkIntact(copyPath)) return true;
    await git(["worktree", "repair", copyPath], projectRoot);
    return worktreeLinkIntact(copyPath);
  };

  /**
   * A copy folder git no longer treats as its own checkout: moved aside with
   * its files (it may hold work made there), never synced or deleted, so a
   * new copy can take its place.
   */
  const setAsideUnlinkedCopy = (owner: string, copyPath: string): void => {
    const aside = `${copyPath}.unlinked-${now()}`;
    fs.renameSync(copyPath, aside);
    logger?.warn("remote_work.unlinked_copy_set_aside", { owner, path: copyPath, aside });
  };

  /** Sidecar journal written before `worktree add` so a crash mid-create can recover cleanly. */
  const pendingCreatePathFor = (owner: string): string =>
    path.join(root, `.pending-${path.basename(pathFor(owner))}.json`);

  const readPendingCreate = (owner: string): { owner: string; head: string; expectedTrees: string[] } | null => {
    const file = pendingCreatePathFor(owner);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (parsed.owner === owner && typeof parsed.head === "string") {
        const trees = Array.isArray(parsed.expectedTrees)
          ? parsed.expectedTrees.filter((t): t is string => typeof t === "string" && t.length > 0)
          : (typeof parsed.expectedTree === "string" && parsed.expectedTree.length > 0 ? [parsed.expectedTree] : []);
        if (trees.length > 0) return { owner, head: parsed.head, expectedTrees: trees };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        logger?.warn("remote_work.pending_create_read_failed", { owner, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return null;
  };

  const clearPendingCreate = (owner: string): void => {
    try {
      fs.rmSync(pendingCreatePathFor(owner), { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        logger?.warn("remote_work.pending_create_clear_failed", {
          owner,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  /**
   * A copy folder the list lost (a damaged or replaced copies.json, or a crash
   * between `worktree add` and `updateCopy`): keep it, list it unsynced unless a
   * matching pending-create journal proves the folder matches our interrupted
   * checkout (or patched sync) cleanly with zero user edits.
   */
  const adoptUnlistedCopy = async (owner: string, source: RemoteWorkSource, timestamp: string): Promise<RemoteWorkCopy | null> => {
    const copyPath = pathFor(owner);
    if (!fs.existsSync(copyPath)) return null;
    if (!(await copyLinked(copyPath))) {
      // A folder with files but no working link may hold work: set aside,
      // never deleted. An empty leftover is the new copy's to replace.
      if (fs.readdirSync(copyPath).length > 0) setAsideUnlinkedCopy(owner, copyPath);
      clearPendingCreate(owner);
      return null;
    }
    // A folder that is there but unreadable is refused, not replaced: it may hold work.
    const head = await gitOrThrow(["rev-parse", "HEAD"], copyPath, "Could not read the code left in this chat's folder there");
    let syncedTree: string | null = null;
    const pending = readPendingCreate(owner);
    if (pending && pending.head.toLowerCase() === head.toLowerCase()) {
      const currentTree = await workingTree(copyPath);
      if (pending.expectedTrees.includes(currentTree)) {
        syncedTree = currentTree;
        logger?.info("remote_work.recovered_interrupted_create", { owner, head });
      }
    }
    logger?.warn("remote_work.adopted_unlisted_copy", { owner, path: copyPath, recovered: syncedTree !== null });
    const copy: RemoteWorkCopy = { owner, path: copyPath, head, branch: source.branch ?? null, machineName: source.machineName ?? null, syncedTree, createdAt: timestamp, lastUsedAt: timestamp };
    updateCopy(owner, () => copy);
    clearPendingCreate(owner);
    return copy;
  };

  /**
   * Which commit the copy is on, for a `--code as-is` answer. Best effort and
   * quick: a git that fails or is slow answers null, never fails the call.
   */
  const describeCopyHead = async (copyPath: string): Promise<RemoteWorkCopyHead | null> => {
    try {
      const shown = await git([...REMOTE_WORK_HEAD_GIT_ARGS], copyPath, { timeoutMs: 10_000 });
      const commit = shown.exitCode === 0 && !shown.timedOut ? parseRemoteWorkHead(shown.stdout) : null;
      if (!commit) {
        logger?.warn("remote_work.copy_head_unread", { exitCode: shown.exitCode, timedOut: shown.timedOut });
        return null;
      }
      const status = await git([...REMOTE_WORK_STATUS_GIT_ARGS], copyPath, { timeoutMs: 10_000 });
      return { ...commit, uncommitted: status.exitCode === 0 && !status.timedOut ? status.stdout.trim().length > 0 : null };
    } catch (error) {
      logger?.warn("remote_work.copy_head_unread", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };
  /** The answer's `copyHead` for a `--code as-is` call; nothing for any other. */
  const copyHeadFor = async (copyPath: string, prepareOptions: RemoteWorkPrepareOptions): Promise<Pick<RemoteWorkPrepareResult, "copyHead">> =>
    (prepareOptions.describeCopy ? { copyHead: await describeCopyHead(copyPath) } : {});

  /**
   * Computes the expected tree SHA of `head` + `patch` in an isolated temporary
   * Git index without modifying any working-tree files or the repo's real index.
   * Used to journal BOTH committed and patched trees before `createCopy` touches
   * the checkout so a crash right after `git apply` still recovers cleanly.
   * Fails closed (throws `RemoteWorkError`) rather than silently omitting the
   * patched tree from the pre-checkout journal.
   */
  const computeExpectedPatchedTree = async (head: string, patch: Buffer): Promise<string> => {
    const tempIndex = path.join(os.tmpdir(), `ade-remote-work-prepatch-${randomUUID()}`);
    const tempPatch = path.join(os.tmpdir(), `ade-remote-work-prepatch-${randomUUID()}.patch`);
    try {
      fs.writeFileSync(tempPatch, patch);
      const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
      await gitOrThrow(["read-tree", head], projectRoot, "Could not prepare the chat's commit tree before patching", { env });
      await gitOrThrow(["apply", "--cached", "--binary", "--whitespace=nowarn", "--", tempPatch], projectRoot, "Could not apply the chat's uncommitted changes", { env });
      const sha = (await gitOrThrow(["write-tree"], projectRoot, "Could not compute the chat's patched tree", { env })).trim();
      if (!sha) {
        throw new RemoteWorkError("git_failed", "Could not compute the chat's patched tree.");
      }
      return sha;
    } catch (error) {
      logger?.warn("remote_work.prepatch_tree_failed", {
        head,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      fs.rmSync(tempIndex, { force: true });
      fs.rmSync(tempPatch, { force: true });
    }
  };

  /** A new copy for `owner` at the chat's commit, synced. */
  const createCopy = async (
    owner: string,
    source: RemoteWorkSource,
    patch: Buffer | null,
    bundle: Buffer | null,
    op: PrepareOpContext,
    timestamp: string,
  ): Promise<RemoteWorkCopy> => {
    const copyPath = pathFor(owner);
    await makeRoomForCopy(owner);
    await ensureCommit(owner, source, bundle, op);
    fs.mkdirSync(root, { recursive: true });
    if (fs.existsSync(copyPath)) removeLaneTrashInBackground(await moveCopyAside(copyPath), trashLogger);
    // Someone deleted the folder: Git would refuse a new copy in its place.
    else await dropCopyRecord(copyPath);
    const expectedTree = await gitOrThrow(["rev-parse", `${source.head}^{tree}`], projectRoot, "Could not read the chat's commit tree");
    // Pre-compute the expected patched tree via a temporary index BEFORE modifying the
    // checkout so a crash after `git apply` (before `workingTree()` or `updateCopy`) still
    // matches our pending-create journal while unexpected user changes remain protected.
    const expectedPatchedTree = patch && patch.length > 0
      ? await computeExpectedPatchedTree(source.head, patch)
      : null;
    const expectedTrees = expectedPatchedTree && expectedPatchedTree !== expectedTree
      ? [expectedTree, expectedPatchedTree]
      : [expectedTree];
    writeTextAtomic(pendingCreatePathFor(owner), JSON.stringify({ owner, head: source.head, expectedTrees, createdAt: timestamp }));
    await gitOrThrow([...op.gitPrefix(), "worktree", "add", "--detach", copyPath, source.head], projectRoot, "Could not make the copy of your code there");
    const syncedTree = await syncCopy(copyPath, source, patch, op);
    if (!expectedTrees.includes(syncedTree)) {
      writeTextAtomic(pendingCreatePathFor(owner), JSON.stringify({ owner, head: source.head, expectedTrees: [...expectedTrees, syncedTree], createdAt: timestamp }));
    }
    const copy: RemoteWorkCopy = {
      owner,
      path: copyPath,
      head: source.head,
      branch: source.branch ?? null,
      machineName: source.machineName ?? null,
      syncedTree,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    updateCopy(owner, () => copy);
    clearPendingCreate(owner);
    logger?.info("remote_work.created", { owner, head: source.head });
    return copy;
  };

  /**
   * Make the copy for `owner` ready for one command: create it on first
   * use, then sync it to `source` unless `mode` says otherwise. The copy is
   * busy until the result's `done` is called. `replacingApp` (a forced App
   * Control relaunch) stops the copy's running app before the sync instead of
   * refusing for its terminal; the launch replaces it anyway.
   */
  const prepare = async (
    owner: string,
    source: RemoteWorkSource,
    mode: RemoteWorkSyncMode = "sync",
    prepareOptions: RemoteWorkPrepareOptions = {},
  ): Promise<RemoteWorkPrepareResult> => {
    if (!SHA.test(source.head)) throw new RemoteWorkError("invalid_source", "The chat's commit id is not valid.");
    const patchBytes = source.patchBase64 ? decodedBase64ByteLength(source.patchBase64) : 0;
    const bundleBytes = source.bundleBase64 ? decodedBase64ByteLength(source.bundleBase64) : 0;
    if (patchBytes === null || bundleBytes === null) {
      throw new RemoteWorkError("invalid_source", "The patch or unpushed commit bundle is not valid base64.");
    }
    if (patchBytes + bundleBytes > REMOTE_WORK_MAX_SYNC_BYTES) {
      const capMiB = REMOTE_WORK_MAX_SYNC_BYTES / (1024 * 1024);
      throw new RemoteWorkError(
        "patch_too_large",
        (bundleBytes > 0
          ? `Your unpushed commits and uncommitted changes together are over ${capMiB} MiB. `
          : `The uncommitted changes are over ${capMiB} MiB. `)
        + "Commit and push them, then run the command again, "
        + "or pass --no-code (for commands that do not need repo files) or --code as-is to reuse the copy without syncing. "
        + "Or carry them over yourself: check out the same commit there, tar the changed files, copy the bundle with daex files push --machine <name> (up to 256 MiB per file), then unpack it and delete the files you deleted, with --code as-is.",
      );
    }
    const patch = source.patchBase64 ? Buffer.from(source.patchBase64, "base64") : null;
    const bundle = source.bundleBase64 ? Buffer.from(source.bundleBase64, "base64") : null;
    if ((patch?.length ?? 0) + (bundle?.length ?? 0) > REMOTE_WORK_MAX_SYNC_BYTES) {
      throw new RemoteWorkError("patch_too_large", `Your unpushed commits and uncommitted changes together are over ${REMOTE_WORK_MAX_SYNC_BYTES / (1024 * 1024)} MiB. Push your branch first.`);
    }
    return await withLock(owner, async () => {
      const op = createPrepareOpContext();
      try {
        const timestamp = new Date(now()).toISOString();
        let copy = get(owner);
        if (copy && fs.existsSync(copy.path) && !(await copyLinked(copy.path))) {
          // Git there would act on the main checkout; never run a command in it.
          if (inUse(owner)) throw busyError();
          setAsideUnlinkedCopy(owner, copy.path);
          copy = null;
        }
        if (!copy || !fs.existsSync(copy.path)) {
          if (inUse(owner)) throw busyError();
          // An adopted folder goes through the guarded sync below; a new copy is synced already.
          const adopted = await adoptUnlistedCopy(owner, source, timestamp);
          if (!adopted) {
            const created = await createCopy(owner, source, patch, bundle, op, timestamp);
            return { path: created.path, created: true, synced: true, keptFiles: [], ...(await copyHeadFor(created.path, prepareOptions)), done: markStarting(owner) };
          }
          copy = adopted;
        }
        if (mode === "none") {
          // Taps and screenshots come many a minute: note the use at most once a minute.
          if (now() - Date.parse(copy.lastUsedAt) > 60_000) {
            updateCopy(owner, (current) => (current ? { ...current, lastUsedAt: timestamp } : current));
          }
          return { path: copy.path, created: false, synced: false, keptFiles: [], ...(await copyHeadFor(copy.path, prepareOptions)), done: markStarting(owner) };
        }
        const syncBusyError = (): RemoteWorkError => new RemoteWorkError(
          "copy_busy",
          `A command still runs in your code there, so it was not synced. Wait for it to end, or stop it: ${SEE_AND_STOP_COMMAND}. `
          + "To use the copy as it is, pass --code as-is; for a repo-independent check, pass --no-code (omit --clone).",
        );
        const appShells = prepareOptions.replacingApp ? copyAppShells(owner) : new Set<string>();
        if (inUse(owner, appShells)) throw syncBusyError();
        const syncingCopy = copy;
        // Files made here (a generated project, a pushed file) stay in place
        // through the sync instead of refusing it; `--discard` still removes them.
        // Answers the files to keep, or refuses for work made there.
        const checkWorkMadeHere = async (): Promise<string[]> => {
          const made = mode === "discard" ? [] : await filesMadeHere(syncingCopy);
          if (mode !== "discard") {
            const reason = await unsyncedWork(syncingCopy, new Set(made));
            if (reason) {
              throw new RemoteWorkError(
                "copy_has_unsynced_work",
                `Your code there was not synced because ${reason}. Pass --code as-is to use the copy as it is `
                + `(and commit and push that work from there: \`${BRAND.CLI} shell start --machine <this machine> --code as-is -- git push origin HEAD:<branch>\`), `
                + "or --code fresh to throw it away.",
              );
            }
          }
          return made;
        };
        let keptFiles = await checkWorkMadeHere();
        // The commit first: a commit that is not on origin refuses here, and the
        // running app must not have been stopped for a launch that refuses.
        await ensureCommit(owner, source, bundle, op);
        if (appShells.size) {
          await stopCopyApps(owner, syncBusyError);
          // The app ran until now and may have saved files: check them again.
          keptFiles = await checkWorkMadeHere();
        }
        const syncedTree = await syncCopy(copy.path, source, patch, op, keptFiles);
        updateCopy(owner, (current) => (current ? {
          ...current,
          head: source.head,
          branch: source.branch ?? current.branch,
          machineName: source.machineName ?? current.machineName,
          syncedTree,
          lastUsedAt: timestamp,
        } : current));
        return { path: copy.path, created: false, synced: true, keptFiles, done: markStarting(owner) };
      } finally {
        await op.cleanup();
      }
    });
  };

  /** `work` resolved, or null once `waitMs` passes first. */
  const waitAtMost = async <T>(work: Promise<T>, waitMs: number): Promise<{ value: T } | null> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        work.then((value) => ({ value })),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  /**
   * `prepare`, for a call that must answer in time. A copy that exists is
   * prepared as usual. A new one is made under its own git budgets: when that
   * takes longer than REMOTE_WORK_FIRST_COPY_WAIT_MS, the answer is
   * `preparing` and the make goes on in the background; the next call for the
   * owner joins it (with the same wait) and then prepares as usual. A background make that failed is
   * that next call's error only when the call is for the same commit; a call
   * for another commit starts over.
   */
  const prepareWithin = async (
    owner: string,
    source: RemoteWorkSource,
    mode: RemoteWorkSyncMode = "sync",
    prepareOptions: RemoteWorkPrepareOptions = {},
  ): Promise<RemoteWorkPrepareWithinResult> => {
    const waitMs = REMOTE_WORK_FIRST_COPY_WAIT_MS;
    const making = state.making.get(owner);
    if (making) {
      if (!(await waitAtMost(making.done, waitMs))) return { preparing: true };
      if (state.making.get(owner) === making) state.making.delete(owner);
      if (making.failure && making.head.toLowerCase() === source.head.toLowerCase()) throw making.failure;
    }
    const existing = get(owner);
    // A copy that lost its git link is rebuilt by `prepare`, which takes as
    // long as a new copy: it goes through the timed path below.
    if (existing && worktreeLinkIntact(existing.path)) return { prepared: await prepare(owner, source, mode, prepareOptions) };

    // No usable copy yet: make it, and answer in time either way.
    const work = prepare(owner, source, mode, prepareOptions);
    const answered = await waitAtMost(work, waitMs);
    if (answered) return { prepared: answered.value };
    const job: BackgroundMake = { done: Promise.resolve(), head: source.head, failure: null };
    job.done = work.then(
      (prepared) => {
        // Nobody runs a command for this make: the copy is not busy.
        prepared.done();
        logger?.info("remote_work.copy_made_after_answer", { owner });
        if (state.making.get(owner) === job) state.making.delete(owner);
      },
      (error: unknown) => {
        job.failure = error;
        logger?.warn("remote_work.copy_make_failed_after_answer", { owner, error: error instanceof Error ? error.message : String(error) });
        setTimeout(() => {
          if (state.making.get(owner) === job) state.making.delete(owner);
        }, FAILED_MAKE_RETENTION_MS).unref?.();
      },
    );
    state.making.set(owner, job);
    logger?.info("remote_work.copy_still_being_made", { owner, waitedMs: waitMs });
    return { preparing: true };
  };

  return {
    get,
    locate,
    list(): RemoteWorkCopy[] {
      return readRegistry().copies;
    },

    prepare,
    prepareWithin,
    describeCopyHead,

    release,

    /**
     * Delete copies unused for a week (unless they hold unpushed work),
     * and copies whose chat was deleted or archived on its own machine.
     * `ownerGone` answers the second; it is never asked about a copy a
     * command or shell uses (its own App Control app aside),
     * and silence (null) keeps the copy.
     */
    async sweep(sweepOptions: {
      ownerGone?: (owner: string) => Promise<{ gone: boolean; archived: boolean } | null>;
    } = {}): Promise<number> {
      const cutoff = now() - REMOTE_WORK_IDLE_MS;
      let released = 0;
      for (const copy of readRegistry().copies) {
        // Its own app (App Control) alone does not make it busy here: the idle
        // cleanup keeps it as a device in use, and a gone chat's removal stops it.
        if (inUse(copy.owner, copyAppShells(copy.owner))) continue;
        // An idle copy kept (its device is in use, or it holds unpushed work)
        // still goes to the gone check: a deleted or archived chat gives its
        // copy, and with it the device, back.
        if (Date.parse(copy.lastUsedAt) < cutoff
          && await releaseIfIdle(copy.owner, { keepUnsynced: true, keepDeviceInUse: true, onlyIfUnusedBefore: cutoff })) {
          released += 1;
          continue;
        }
        const answer = sweepOptions.ownerGone
          ? await sweepOptions.ownerGone(copy.owner).catch((error: unknown) => {
            logger?.warn("remote_work.owner_check_failed", { owner: copy.owner, error: error instanceof Error ? error.message : String(error) });
            return null;
          })
          : null;
        // An archived chat can come back: its unpushed work stays until a person deletes it.
        if (answer?.gone && await releaseIfIdle(copy.owner, answer.archived ? { keepUnsynced: true, releaseDevicesWhenKept: true } : {})) {
          released += 1;
          logger?.info("remote_work.owner_gone", { owner: copy.owner, archived: answer.archived });
        }
      }
      // Files an earlier delete could not take.
      await sweepLaneDeletingTrash(root, trashLogger);
      // A drive that is away reads as "no copies": the project stays listed.
      if (fs.existsSync(root)) listOnMachine(readRegistry());
      return released;
    },
  };
}

export type RemoteWorkCopyService = ReturnType<typeof createRemoteWorkCopyService>;

/**
 * A work copy a release removed or kept: its checkout here and its folder.
 * `reason`: why it was kept, when that is known, or which files of a removed one still wait for their delete.
 */
export type RemoteWorkReleasedCopy = { projectRoot: string; path: string; reason?: string };

/**
 * A chat on another machine deleting its own work copies here: `ade shell
 * clean --machine <this machine>`, or its brain saying the chat was archived
 * or deleted (`ended`).
 *
 * In every checkout of `projectRoot`'s repository here, not only the one the
 * call landed in: a machine can hold two, and the pick between them has
 * changed between days, leaving a copy in each. Each removal names its
 * folder, so the caller says only what was deleted, and where. With `ended`
 * every copy the chat has here goes (any project): its shells in each copy's
 * project stop first, and one that is still busy is kept for the hourly sweep
 * instead of failing the rest. `keepUnsynced`: a copy holding work nobody
 * pushed stays, as the sweep keeps it. `everyProject`: as `ended`, but its
 * shells are left alone (the copy was named by its id, which the chat's copies
 * in every project here share).
 */
export async function releaseChatRemoteWork(args: {
  projectRoot: string;
  owner: string;
  ended: boolean;
  keepUnsynced: boolean;
  everyProject?: boolean;
  logger?: RemoteWorkLogger;
  adeHome?: string;
  /** As `remoteWorkCopiesInRepo`'s. */
  sameRepository?: (left: string, right: string) => boolean;
}): Promise<{ removed: RemoteWorkReleasedCopy[]; kept: RemoteWorkReleasedCopy[] }> {
  const { projectRoot, owner, ended, keepUnsynced, logger } = args;
  const everyProject = ended || args.everyProject === true;
  const adeHome = args.adeHome ?? defaultAdeHome();
  const removed: RemoteWorkReleasedCopy[] = [];
  const kept: RemoteWorkReleasedCopy[] = [];
  const others = (everyProject
    ? listMachineRemoteWorkCopies(adeHome, logger).filter((copy) => copy.owner === owner)
    : remoteWorkCopiesInRepo(projectRoot, owner, adeHome, logger, args.sameRepository))
    .filter((copy) => !pathsEqual(copy.projectRoot, projectRoot));
  const releaseOne = async (root: string, copyPath: string, service: RemoteWorkCopyService) => {
    if (ended) {
      // Its shells run in the copy's own project's runtime, not only the one this call landed in.
      try {
        projectStateFor(root).stopShells?.(owner);
      } catch (error) {
        logger?.warn("remote_work.ended_shell_stop_failed", { owner, error: error instanceof Error ? error.message : String(error) });
      }
    }
    let reason: string | undefined;
    try {
      const released = await service.release(owner, {
        keepUnsynced,
        releaseDevicesWhenKept: ended,
        onKeptUnsynced: (why) => { reason = why; },
      });
      if (released) removed.push({ projectRoot: root, path: copyPath });
      else if (service.get(owner)) kept.push({ projectRoot: root, path: copyPath, ...(reason ? { reason } : {}) });
    } catch (error) {
      // The copy is gone and off the list: a second try would find nothing, so this is the answer.
      if (error instanceof RemoteWorkError && error.code === "copy_left_files") {
        removed.push({ projectRoot: root, path: copyPath, reason: error.message });
        return;
      }
      const keptReason = copyKeptReason(error);
      if (!everyProject || !keptReason) throw error;
      kept.push({ projectRoot: root, path: copyPath, reason: keptReason });
    }
  };
  const here = createRemoteWorkCopyService({ projectRoot, logger, adeHome });
  await releaseOne(projectRoot, here.locate(owner), here);
  for (const copy of others) {
    await releaseOne(copy.projectRoot, copy.path, createRemoteWorkCopyService({ projectRoot: copy.projectRoot, logger, adeHome }));
  }
  if (ended) logger?.info("remote_work.chat_ended_released", { removed: removed.length, kept: kept.length, keepUnsynced });
  return { removed, kept };
}

type LaneLookup = ((laneId: string) => Promise<string | null> | string | null) | null | undefined;

/**
 * A device or screen service's lane lookups, with a chat on another machine
 * standing in for a lane by its work copy here (`remote-work-…`): the copy is
 * the lane's folder, named for that chat's machine. Any other lane goes to
 * `lookups`.
 */
export function withRemoteWorkLaneResolvers(
  projectRoot: string,
  lookups: { resolveLaneWorktreePath?: LaneLookup; resolveLaneName?: LaneLookup },
): {
  resolveLaneWorktreePath: (laneId: string) => Promise<string | null> | string | null;
  resolveLaneName: (laneId: string) => Promise<string | null> | string | null;
} {
  return {
    resolveLaneWorktreePath: (laneId) => (isRemoteWorkLaneId(laneId)
      ? remoteWorkLaneSummary(projectRoot, laneId)?.path ?? null
      : lookups.resolveLaneWorktreePath?.(laneId) ?? null),
    resolveLaneName: (laneId) => (isRemoteWorkLaneId(laneId)
      ? remoteWorkLaneSummary(projectRoot, laneId)?.name ?? null
      : lookups.resolveLaneName?.(laneId) ?? null),
  };
}

/**
 * How a project's runtime tells whether a shell still runs in a copy (its
 * terminals), and stops an owner's shells when its chat ended
 * (`releaseChatRemoteWork`). Registered once when the runtime starts; the
 * returned function removes it when the runtime is disposed. A project with
 * no runtime has no running shells. `ignoring` holds terminal ids not to
 * count (the copy's own App Control app, which the removal stops itself).
 */
export function registerRemoteWorkShellCheck(
  projectRoot: string,
  shellRunsIn: (owner: string, ignoring: ReadonlySet<string>) => boolean,
  stopShells?: (owner: string) => void,
): () => void {
  const state = projectStateFor(projectRoot);
  state.shellRunsIn = shellRunsIn;
  state.stopShells = stopShells ?? null;
  return () => {
    if (state.shellRunsIn === shellRunsIn) {
      state.shellRunsIn = null;
      state.stopShells = null;
    }
  };
}

/**
 * How a device service (the iOS simulator, the Android emulator) tells the
 * idle and low-disk cleanups that a copy's device is in use: booted,
 * streaming or claimed for the copy's lane id (`remote-work-…`). Registered
 * by each service when it starts; the returned function removes it.
 */
export function registerRemoteWorkDeviceCheck(projectRoot: string, deviceInUse: (laneId: string) => boolean): () => void {
  const state = projectStateFor(projectRoot);
  state.deviceInUse.add(deviceInUse);
  return () => {
    state.deviceInUse.delete(deviceInUse);
  };
}

/**
 * How App Control names the terminal a copy's app runs in and stops it, so
 * removing the copy (or a forced relaunch's sync) stops that app instead of
 * refusing for it. Registered by the service when it starts; the returned
 * function removes it.
 */
export function registerRemoteWorkCopyApp(projectRoot: string, app: RemoteWorkCopyApp): () => void {
  const state = projectStateFor(projectRoot);
  state.copyApps.add(app);
  return () => {
    state.copyApps.delete(app);
  };
}

/**
 * Calls `listener` with the copy's lane id (`remote-work-…`) each time a copy
 * of this project is deleted here: `ade shell clean`, a delete in Settings,
 * the idle or low-disk sweep, or its chat gone. The Android service gives the
 * copy's device back on it. A copy deleted while no listener runs is caught
 * by that service's start-up pass. Returns the function that removes it.
 */
export function onRemoteWorkCopyReleased(projectRoot: string, listener: (laneId: string) => void): () => void {
  const state = projectStateFor(projectRoot);
  state.released.add(listener);
  return () => {
    state.released.delete(listener);
  };
}

function notifyCopyReleased(projectRoot: string, owner: string, logger?: RemoteWorkLogger): void {
  const laneId = remoteWorkLaneIdFor(owner);
  for (const listener of projectStateFor(projectRoot).released) {
    try {
      listener(laneId);
    } catch (error) {
      logger?.warn("remote_work.release_listener_failed", { owner, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

const NO_TERMINALS: ReadonlySet<string> = new Set();

/** A command was readied for this copy and has not started, or a shell (other than `ignoring`) still runs in it. */
export function isRemoteWorkCopyInUse(projectRoot: string, owner: string, ignoring: ReadonlySet<string> = NO_TERMINALS): boolean {
  const state = projectStateFor(projectRoot);
  if ((state.starting.get(owner) ?? 0) > 0) return true;
  try {
    return state.shellRunsIn?.(owner, ignoring) === true;
  } catch (error) {
    // The runtime's terminals could not be read: count the copy as in use, so nothing is deleted on a guess.
    console.warn(`[remote_work] could not tell whether a shell runs in ${owner}'s work copy`, error);
    return true;
  }
}

/** A device service says this copy's simulator or emulator is in use. An answer that cannot be read counts as in use. */
export function remoteWorkCopyDrivesDevice(projectRoot: string, owner: string): boolean {
  const laneId = remoteWorkLaneIdFor(owner);
  for (const deviceInUse of projectStateFor(projectRoot).deviceInUse) {
    try {
      if (deviceInUse(laneId)) return true;
    } catch (error) {
      console.warn(`[remote_work] could not tell whether ${owner}'s work copy drives a device`, error);
      return true;
    }
  }
  return false;
}

/** Any project's device service here says the lane `laneId` (a folder copy's, which any project may run) drives a device. */
export function remoteWorkLaneDrivesDevice(laneId: string): boolean {
  for (const state of projectStates.values()) {
    for (const deviceInUse of state.deviceInUse) {
      try {
        if (deviceInUse(laneId)) return true;
      } catch (error) {
        console.warn(`[remote_work] could not tell whether lane ${laneId} drives a device`, error);
        return true;
      }
    }
  }
  return false;
}

/**
 * One sweep of every project on this machine that holds work copies (the
 * brain runs it on a timer). `ownerGone` names a copy's chat as gone or
 * archived on its own machine; see `sweep`.
 */
export async function sweepMachineRemoteWork(sweepOptions: {
  adeHome?: string;
  logger?: RemoteWorkLogger;
  ownerGone?: (owner: string) => Promise<{ gone: boolean; archived: boolean } | null>;
} = {}): Promise<number> {
  let released = 0;
  for (const entry of readMachineIndex(sweepOptions.adeHome ?? defaultAdeHome(), sweepOptions.logger).projects) {
    try {
      released += await createRemoteWorkCopyService({ projectRoot: entry.projectRoot, adeHome: sweepOptions.adeHome, logger: sweepOptions.logger })
        .sweep({ ownerGone: sweepOptions.ownerGone });
    } catch (error) {
      sweepOptions.logger?.warn("remote_work.sweep_failed", { projectRoot: entry.projectRoot, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return released;
}

function isCopy(value: unknown): value is RemoteWorkCopy {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.owner === "string"
    && typeof record.path === "string"
    && typeof record.head === "string"
    && typeof record.createdAt === "string"
    && typeof record.lastUsedAt === "string";
}

/**
 * Bytes a copy takes on disk, counting what its commands installed and built.
 * Null when the walk runs past `budgetMs` (a copy with a huge node_modules):
 * a person sees "size unknown" rather than a list that never loads.
 */
export async function measureRemoteWorkCopy(copyPath: string, budgetMs = 3_000): Promise<number | null> {
  const deadline = Date.now() + budgetMs;
  let total = 0;
  const pending = [copyPath];
  while (pending.length) {
    if (Date.now() > deadline) return null;
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if (entry.isFile()) {
        try {
          total += (await fs.promises.lstat(full)).size;
        } catch {
          // Gone between the read and the stat.
        }
      }
    }
  }
  return total;
}

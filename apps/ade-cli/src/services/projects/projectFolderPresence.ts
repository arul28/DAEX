import fs from "node:fs";
import path from "node:path";
import { spawnOffThread } from "../../../../desktop/src/main/services/shared/offThreadSpawn";
import { isEmbeddedAdeRuntime } from "../../../../desktop/src/main/services/shared/processExecution";
import { pathKey } from "../../../../desktop/src/main/services/shared/pathCompare";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import { worktreeParentFromPath } from "../../../../desktop/src/shared/linkedWorktree";
import type { FolderPresence } from "../../../../desktop/src/shared/projectFolderState";
import type { WorktreeParentRef } from "../../../../desktop/src/shared/types/core";
import { volumeOf } from "./projectRootAccessMonitor";
import { readLinkedWorktreeParentRoot } from "./projectRoots";

/**
 * Whether registered projects' folders are on this machine, without ever
 * blocking the brain's event loop. Used by `projects.list`, `projects prune`
 * and ADE MCP's project picking.
 */

/** Stats past this are left unknown, so a hung network mount can't stall a caller. */
const FOLDER_CHECK_BUDGET_MS = 250;
/** How long a folder that is there is reused; the list is read often and folders rarely move. */
const FOLDER_PRESENCE_TTL_MS = 10_000;
/**
 * How long any other answer is reused. Short, so a folder that comes back
 * (a re-clone right after "the folder is gone", a drive plugged back in)
 * reads as there almost at once.
 */
const FOLDER_ABSENCE_TTL_MS = 2_000;

/**
 * Where a project's folder stands on this machine:
 * - `present`: the folder is there.
 * - `gone`: it is not, and the drive it lives on is (the folder was deleted).
 * - `driveMissing`: it is not, and neither is its drive (an unplugged or
 *   unmounted drive, an unmapped drive letter); it may come back with it.
 * - `unknown`: the check failed for another reason (no permission) or ran
 *   out of time.
 */
export type ProjectFolderState = "present" | "gone" | "driveMissing" | "unknown";

type PresenceEntry = {
  startedAt: number;
  /** When the check settled, and its answer; null while it is pending. */
  settledAt: number | null;
  state: ProjectFolderState | null;
  /** Resolves once `state` is set. */
  check: Promise<void>;
};

/**
 * One stat per folder at a time, its answer reused for a few seconds. A stat
 * on an unreachable drive holds a libuv thread until the OS gives up, so a
 * fresh stat on every list would pile up behind it and starve the brain's
 * other file, crypto and zlib work.
 */
const folderPresence = new Map<string, PresenceEntry>();

/** A healthy disk answers well within this. Past it, a check that is still out counts as not answering. */
const FOLDER_ANSWER_MS = 50;
/** Folders whose last check failed or did not answer in time. One leaves only once a check does. */
const notAnswering = new Set<string>();

/** Folders whose last answer is kept past its time; the oldest go first. */
const LAST_ANSWER_LIMIT = 512;
/**
 * What each folder's last check found, `unknown` aside, for a project list
 * only (`readProjectFolderMarks`). A caller that acts on "gone" never reads it.
 */
const lastFolderStates = new Map<string, Exclude<ProjectFolderState, "unknown">>();

// Invalidate cached disk reads at the probe, even if a new list sees the
// drive back before the previous list gets as far as this project.
const folderGenerations = new Map<string, () => boolean>();

export function folderReadGuard(rootPath: string): () => boolean {
  const key = pathKey(rootPath);
  const previous = folderGenerations.get(key);
  if (previous) return previous;
  const valid = (): boolean => folderGenerations.get(key) === valid;
  folderGenerations.set(key, valid);
  if (folderGenerations.size > LAST_ANSWER_LIMIT) {
    const oldest = folderGenerations.keys().next().value;
    if (oldest !== undefined) folderGenerations.delete(oldest);
  }
  return valid;
}

function markNotAnswering(rootPath: string): void {
  notAnswering.add(rootPath);
  folderGenerations.delete(pathKey(rootPath));
}

function rememberFolderState(rootPath: string, state: ProjectFolderState): void {
  if (state === "unknown") return;
  lastFolderStates.delete(rootPath);
  lastFolderStates.set(rootPath, state);
  if (lastFolderStates.size <= LAST_ANSWER_LIMIT) return;
  const oldest = lastFolderStates.keys().next().value;
  if (oldest !== undefined) lastFolderStates.delete(oldest);
}

function isMissing(error: NodeJS.ErrnoException | null | undefined): boolean {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function trimTrailingSeparators(rootPath: string): string {
  const trimmed = rootPath.replace(/[\\/]+$/, "");
  return trimmed || rootPath;
}

/**
 * The roots of the removable or network volume a path is on, when its path
 * says so: `/Volumes/<name>` (macOS), `/media/<user>/<name>`,
 * `/run/media/<user>/<name>` and `/mnt/<name>` (Linux), the drive or share
 * (Windows). Outermost first; includes the path itself when it is one.
 */
function volumeRoots(rootPath: string): string[] {
  if (process.platform === "win32") {
    const root = path.win32.parse(rootPath).root;
    return root ? [root] : [];
  }
  const parts = trimTrailingSeparators(rootPath).split("/");
  const depths = parts[1] === "Volumes" || parts[1] === "mnt"
    ? [2]
    : parts[1] === "media"
      ? [2, 3]
      : parts[1] === "run" && parts[2] === "media" ? [4] : [];
  return depths.filter((depth) => depth < parts.length).map((depth) => parts.slice(0, depth + 1).join("/"));
}

/** Whether `root` is a mount point: another device than its parent folder. */
async function isMountPoint(root: string): Promise<boolean> {
  const own = await fs.promises.stat(root);
  const parent = await fs.promises.stat(path.dirname(root));
  return own.dev !== parent.dev;
}

/**
 * A folder that is not there: gone, unless the volume it lives on is missing
 * too. Then the folder may come back with the drive. A volume is missing when
 * its root is not there (an unplugged drive, an unmapped drive letter, a
 * project that is itself the root of a drive) or, off Windows, when none of
 * its roots is a mount point: an fstab mount point under /mnt or /media stays
 * behind as an empty folder while its drive is unmounted. (A plain folder
 * under /mnt that is not a mount point reads the same way: unknown, so it is
 * never pruned by mistake.)
 */
async function absentFolderState(rootPath: string): Promise<ProjectFolderState> {
  const roots = volumeRoots(rootPath);
  if (!roots.length) return "gone";
  const own = trimTrailingSeparators(rootPath);
  for (const root of roots) {
    // The project is the drive's root, and it is not there: the drive is not.
    if (trimTrailingSeparators(root) === own) return "driveMissing";
    try {
      await fs.promises.stat(root);
    } catch {
      // The drive is missing, or can't be checked: either way the folder may be there.
      return "driveMissing";
    }
  }
  if (process.platform === "win32") return "gone";
  for (const root of roots) {
    try {
      if (await isMountPoint(root)) return "gone";
    } catch {
      return "driveMissing";
    }
  }
  return "driveMissing";
}

function entryFresh(entry: PresenceEntry, now: number): boolean {
  if (entry.settledAt === null) return true;
  const ttl = entry.state === "present" ? FOLDER_PRESENCE_TTL_MS : FOLDER_ABSENCE_TTL_MS;
  return now - entry.settledAt < ttl;
}

/**
 * What a settled check says to a caller that waits `budgetMs`. "No folder"
 * after a longer wait is what a dead network share says once the system gives
 * up on it, so it is no answer about the folder, whoever started the check.
 */
function answerWithin(entry: PresenceEntry, budgetMs: number): ProjectFolderState {
  if (entry.settledAt === null || entry.state === null) return "unknown";
  if (entry.state !== "present" && entry.settledAt - entry.startedAt >= budgetMs) return "unknown";
  return entry.state;
}

// Node runs this same self-contained function with -e. Only indexes and
// error codes travel back. A child can confirm presence, never deletion.
export const FOLDER_PROBE_COMMAND = "__ade-folder-probe";

export async function runFolderProbeBatch(stat: typeof fs.promises.stat): Promise<void> {
  try {
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      input += chunk;
      if (input.length > 1024 * 1024) throw new Error("Oversize folder batch");
    }
    const roots: unknown = JSON.parse(input);
    if (!Array.isArray(roots) || roots.length > 512 || !roots.every((root) => typeof root === "string")) {
      throw new Error("Invalid folder batch");
    }
    await Promise.all(roots.map(async (root, index) => {
      let result = "unknown";
      try {
        if ((await stat(root)).isDirectory()) result = "present";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") result = code ?? "error";
      }
      // Flush individual answers even when a sibling hangs or the CLI exits.
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(index + " " + result + "\n", (error) => error ? reject(error) : resolve());
      });
    }));
  } catch {
    // The parent reports failure. Never print input or a path-bearing error.
    process.exitCode = 1;
  }
}

type ProbeLogger = { warn(event: string, meta: Record<string, unknown>): void };
let probeLogger: ProbeLogger | undefined;
export function configureFolderProbeLogger(logger: ProbeLogger): void {
  probeLogger = logger;
}

const nextWarning = new Map<string, number>();
function warnProbe(stage: "spawn" | "stat" | "child", code?: string): void {
  const now = Date.now();
  if (!probeLogger || now < (nextWarning.get(stage) ?? 0)) return;
  nextWarning.set(stage, now + 60_000);
  const reason = code && ["ENOENT", "EACCES", "EPERM", "EIO", "EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "ETIMEDOUT"].includes(code)
    ? code : "other";
  probeLogger.warn("project_folder.probe_failed", { stage, reason });
}

type PendingProbe = {
  root: string;
  volume: string;
  group: string;
  ready: boolean;
  take(): void;
  resolve(state: ProjectFolderState): void;
};

async function isolatedFolderProbes(batch: PendingProbe[]): Promise<void> {
  const args = isEmbeddedAdeRuntime()
    ? [FOLDER_PROBE_COMMAND]
    : ["-e", "(" + runFolderProbeBatch.toString() + ")(require('node:fs').promises.stat)"];
  try {
    const child = spawnOffThread(process.execPath, args, {
      envPatch: {
        ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: undefined,
        ADE_CLI_NO_DELEGATE: "1", DAEX_CLI_NO_DELEGATE: "1",
      },
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 1_500);
      let pending = "";
      child.stdout.on("data", (chunk: Buffer) => {
        const lines = (pending + chunk.toString("utf8")).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const match = /^(\d+) (\w+)$/.exec(line);
          if (!match) continue;
          const probe = batch[Number(match[1])];
          if (!probe) continue;
          if (match[2] !== "present" && match[2] !== "unknown") warnProbe("stat", match[2]);
          probe.resolve(match[2] === "present" ? "present" : "unknown");
        }
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        warnProbe("spawn", error.code);
        resolve();
      });
      child.once("close", (code: number | null) => {
        clearTimeout(timer);
        if (code !== 0) warnProbe("child", code === null ? "ETIMEDOUT" : undefined);
        resolve();
      });
      child.stdin.end(JSON.stringify(batch.map((probe) => probe.root)));
    });
  } catch (error) {
    warnProbe("spawn", (error as NodeJS.ErrnoException).code);
  } finally {
    for (const probe of batch) probe.resolve("unknown");
  }
}

// Reserve one parent worker even if two root monitors stall. Keep each
// volume reserved until its OS request or child actually finishes.
const waitingProbes = new Set<PendingProbe>();
const busyVolumes = new Set<string>();
let poolBusy = false;
let children = 0;

async function pooledProbe(root: string): Promise<ProjectFolderState> {
  try {
    return (await fs.promises.stat(root)).isDirectory() ? "present" : "gone";
  } catch (error) {
    if (isMissing(error as NodeJS.ErrnoException)) return absentFolderState(root);
    warnProbe("stat", (error as NodeJS.ErrnoException).code);
    return "unknown";
  }
}

function dispatchProbes(): void {
  for (const first of waitingProbes) {
    if (poolBusy && children >= 2) break;
    if (busyVolumes.has(first.volume)) continue;
    if (!poolBusy) {
      first.take();
      poolBusy = true;
      busyVolumes.add(first.volume);
      void pooledProbe(first.root).then(first.resolve).finally(() => {
        busyVolumes.delete(first.volume);
        poolBusy = false;
        dispatchProbes();
      });
    } else if (first.ready) {
      // Take siblings together before their individual timers fire. One
      // process per folder would exhaust the deadline on healthy drives.
      const batch: PendingProbe[] = [];
      let size = 2;
      for (const probe of waitingProbes) {
        if (probe.group !== first.group || busyVolumes.has(probe.volume)) continue;
        size += JSON.stringify(probe.root).length + 1;
        if (size > 1024 * 1024 || batch.length >= 512) break;
        probe.take();
        batch.push(probe);
      }
      if (!batch.length) continue;
      children++;
      for (const probe of batch) busyVolumes.add(probe.volume);
      void isolatedFolderProbes(batch).finally(() => {
        for (const probe of batch) busyVolumes.delete(probe.volume);
        children--;
        dispatchProbes();
      });
    }
  }
}

function probeFolder(root: string): Promise<ProjectFolderState> {
  const device = volumeOf(root);
  const volume = pathKey(device);
  // For ordinary Unix paths volumeOf returns the path itself. They can
  // share an overflow process without changing their admission keys.
  const group = process.platform !== "win32" && device === root && !volumeRoots(root).length ? "" : volume;
  return new Promise((resolve) => {
    const probe: PendingProbe = {
      root, volume, group, resolve, ready: false,
      take() {
        waitingProbes.delete(probe);
        clearTimeout(slow);
        clearTimeout(expiry);
      },
    };
    const slow = setTimeout(() => {
      probe.ready = true;
      dispatchProbes();
    }, FOLDER_ANSWER_MS);
    const expiry = setTimeout(() => {
      probe.take();
      resolve("unknown");
    }, FOLDER_CHECK_BUDGET_MS);
    waitingProbes.add(probe);
    dispatchProbes();
  });
}

function startCheck(rootPath: string): PresenceEntry {
  const entry: PresenceEntry = { startedAt: Date.now(), settledAt: null, state: null, check: Promise.resolve() };
  entry.check = probeFolder(rootPath).then((state) => {
    entry.state = state;
    entry.settledAt = Date.now();
    // By the usual wait, not `FOLDER_ANSWER_MS`: a busy brain alone takes that long to hear of a deleted folder.
    const answer = answerWithin(entry, FOLDER_CHECK_BUDGET_MS);
    rememberFolderState(rootPath, answer);
    if (answer === "unknown") markNotAnswering(rootPath);
    else {
      if (answer !== "present") folderGenerations.delete(pathKey(rootPath));
      notAnswering.delete(rootPath);
    }
  });
  folderPresence.set(rootPath, entry);
  return entry;
}

async function checkFolderState(rootPath: string, budgetMs: number, fresh: boolean): Promise<ProjectFolderState> {
  const cached = folderPresence.get(rootPath);
  const now = Date.now();
  // One stat at a time per folder. One still pending past the budget is on
  // a hung mount: answer unknown at once instead of waiting it out again.
  if (cached && cached.settledAt === null && now - cached.startedAt >= budgetMs) {
    markNotAnswering(rootPath);
    return "unknown";
  }
  const entry = cached && (cached.settledAt === null || (!fresh && entryFresh(cached, now))) ? cached : startCheck(rootPath);
  await entry.check;
  return answerWithin(entry, budgetMs);
}

/**
 * Where each project's folder stands, by index. Async stats on the thread
 * pool under one deadline: nothing blocks the event loop.
 * `fresh` re-checks folders whose answer is cached (a pending check is still
 * shared), for a caller about to act on the answer, like a prune.
 */
export async function readProjectFolderStates(
  records: readonly { rootPath: string }[],
  options: { budgetMs?: number; fresh?: boolean } = {},
): Promise<ProjectFolderState[]> {
  const budgetMs = options.budgetMs ?? FOLDER_CHECK_BUDGET_MS;
  const states = new Array<ProjectFolderState>(records.length).fill("unknown");
  // Drop answers past their time, so a removed project's folder isn't kept forever.
  const now = Date.now();
  for (const [rootPath, entry] of folderPresence) {
    if (!entryFresh(entry, now)) folderPresence.delete(rootPath);
  }
  const checks = Promise.all(records.map((record, index) =>
    checkFolderState(record.rootPath, budgetMs, options.fresh === true).then((value) => { states[index] = value; })));
  await withTimeout(checks, budgetMs);
  for (const { rootPath } of records) {
    if (folderPresence.get(rootPath)?.settledAt === null) markNotAnswering(rootPath);
  }
  // A copy, so a stat that lands after the deadline can't change an answer
  // that was already sent.
  return [...states];
}

/**
 * Whether a blocking read of the folder could hold the whole brain now: its
 * last check failed or did not answer in time, or one is out for longer than a
 * healthy disk takes. Never waits. A folder nobody asked about reads as
 * answering; one that did not answer is asked again here once that is old, so
 * it is read again soon after its disk comes back.
 */
export function folderIsNotAnswering(rootPath: string): boolean {
  const entry = folderPresence.get(rootPath);
  const now = Date.now();
  if (entry && entry.settledAt === null && now - entry.startedAt >= FOLDER_ANSWER_MS) markNotAnswering(rootPath);
  if (!notAnswering.has(rootPath)) return false;
  if (!entry || !entryFresh(entry, now)) startCheck(rootPath);
  return true;
}

/**
 * Whether each project's folder is on this machine, by index: `false` when it
 * is gone, `undefined` when that is unknown: the check failed for another
 * reason (no permission), ran out of time, or the folder's drive is not
 * plugged in.
 */
export async function readProjectFolderPresence(
  records: readonly { rootPath: string }[],
  options: { budgetMs?: number; fresh?: boolean } = {},
): Promise<Array<boolean | undefined>> {
  const states = await readProjectFolderStates(records, options);
  return states.map((state) => (state === "present" ? true : state === "gone" ? false : undefined));
}

type WorktreeEntry = {
  startedAt: number;
  settledAt: number | null;
  /** The last answer a read gave: the main checkout, or null for a folder that is no worktree. Undefined: none yet. */
  known: string | null | undefined;
  check: Promise<void>;
};

/**
 * How long the first read of a folder may take. A folder with no answer yet
 * would be listed as a checkout of its own, so a busy disk gets longer here
 * than a folder whose last answer still stands.
 */
const FIRST_WORKTREE_READ_BUDGET_MS = 1_000;

/** One read per folder at a time, as `folderPresence`: a hung drive holds one thread, not one per list. */
const folderWorktrees = new Map<string, WorktreeEntry>();

/** Starts a read when the last answer is old. Resolves once the answer is current, and never rejects. */
function refreshWorktreeParent(rootPath: string, now: number): Promise<void> {
  const cached = folderWorktrees.get(rootPath);
  if (cached && (cached.settledAt === null || now - cached.settledAt < FOLDER_PRESENCE_TTL_MS)) return cached.check;
  const entry: WorktreeEntry = { startedAt: now, settledAt: null, known: cached?.known, check: Promise.resolve() };
  entry.check = readLinkedWorktreeParentRoot(rootPath).then((parent) => {
    entry.settledAt = Date.now();
    // Files that can't be read say nothing, so the last answer stands.
    if (parent !== undefined) entry.known = parent;
  });
  folderWorktrees.delete(rootPath);
  folderWorktrees.set(rootPath, entry);
  for (const [oldest, { settledAt }] of folderWorktrees) {
    if (folderWorktrees.size <= LAST_ANSWER_LIMIT) break;
    if (settledAt !== null) folderWorktrees.delete(oldest);
  }
  return entry.check;
}

/**
 * What a project list says of each folder, by index: whether it is there
 * (`exists`, `folderState`), and the main checkout
 * when it is a Git worktree of one (`worktreeOf`, null for a folder that was
 * read and is none). Such a folder is not a checkout of its own, so a list of a
 * repository's checkouts leaves it out. A check that runs out of time is no
 * answer: the folder's last one stands, so a sleeping disk does not reorder a
 * repository's checkouts. Only a folder that answered just now as there is read.
 * The same goes for that read: without a last answer, what the path says
 * (`worktreeParentFromPath`), and the read goes on for the next list.
 * Nothing blocks the event loop.
 */
export async function readProjectFolderMarks(
  records: readonly { rootPath: string }[],
  options: { budgetMs?: number } = {},
): Promise<Array<FolderPresence & { worktreeOf?: WorktreeParentRef | null }>> {
  const budgetMs = options.budgetMs ?? FOLDER_CHECK_BUDGET_MS;
  const states = await readProjectFolderStates(records, { budgetMs });
  const now = Date.now();
  const known: Promise<void>[] = [];
  const first: Promise<void>[] = [];
  records.forEach((record, index) => {
    if (states[index] !== "present") return;
    const check = refreshWorktreeParent(record.rootPath, now);
    const entry = folderWorktrees.get(record.rootPath);
    if (entry?.known !== undefined) known.push(check);
    // One still pending past the long wait is on a hung mount: do not wait it out again.
    else if (entry && now - entry.startedAt < FIRST_WORKTREE_READ_BUDGET_MS) first.push(check);
  });
  await Promise.all([
    withTimeout(Promise.all(known), budgetMs),
    withTimeout(Promise.all(first), options.budgetMs ?? FIRST_WORKTREE_READ_BUDGET_MS),
  ]);
  return records.map((record, index) => {
    const answered = states[index]!;
    const state = answered === "unknown" ? lastFolderStates.get(record.rootPath) ?? answered : answered;
    const parent = folderWorktrees.get(record.rootPath)?.known;
    const worktreeOf = parent
      ? { rootPath: parent, displayName: path.basename(parent) }
      : parent === undefined ? worktreeParentFromPath(record.rootPath) ?? undefined : null;
    const presence: FolderPresence = state === "driveMissing" || state === "unknown"
      ? { folderState: state }
      // Still ranked as there, and a caller that would read the folder itself hears that its disk is not answering.
      : state === "present" ? { exists: true, ...(answered === "unknown" ? { folderState: answered } : {}) } : { exists: false };
    return { ...presence, ...(worktreeOf === undefined ? {} : { worktreeOf }) };
  });
}

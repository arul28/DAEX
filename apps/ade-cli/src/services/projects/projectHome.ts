import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathKey, pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { TIMER_NOTES_COMPLETE_FILE } from "../../../../desktop/src/main/services/chat/timersStartedHere";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { isAtOwnPlace, pathKeyAcrossDataFolderMove, resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import { MOVED_PROJECTS_FILE } from "../../../../account-directory/src/cloud/computerCommands";
import { ExclusiveFileLockTimeoutError, withExclusiveFileLockSync } from "../../lib/exclusiveFileLock";
import { resolveMachineAdeDir } from "./machineLayout";
import { realpathIfExists } from "./projectRoots";

/**
 * A project's folder in DAEX's own home on this computer. Its settings live
 * here, never in the project: a file that comes with a repository does nothing.
 *
 *   <DAEX home>/project-data/<key>/        `key`: 32 random hex digits
 *     project.json                         which folder on this computer it belongs to
 *     local.yaml, local.secret.yaml, …     the names they had in the project's data folder
 *     timers/                              which timers of its chats run on this computer (`timersStartedHere.ts`)
 *   <DAEX home>/project-data/<path>.home   the key of the project at one path (a hash of it)
 *   <project>/.daex/project-keys/<key>     empty; goes along when the project folder is copied
 *
 * The key is random because a project's path, and so its id, changes. How a
 * project finds its folder again:
 * - the same folder on disk (its file number and its time of creation), also
 *   after a rename or a move on the same drive;
 * - the key in the project: a copy, a restored backup or a move to another
 *   drive. Another folder than the one the key belongs to gets a copy of the
 *   settings, as a copied project folder always had.
 * A new clone in the place of an old one has neither, and starts empty. Where
 * the file system cannot identify a folder, the key alone tells them apart.
 * A data folder that is a link to another place holds no key.
 *
 * Settings an older DAEX kept in the project come over once, at the first open
 * of a project this computer already had (`settingsFromProjectFolder`). The old
 * files stay for that older DAEX. A project that is new here takes nothing.
 * The timers of its chats go the same way: they run on here, or wait for Resume.
 */

/** In the folder of a project that is new here: the timers that came with it wait for Resume. */
const NEW_HERE: readonly [string, Buffer] = [TIMER_NOTES_COMPLETE_FILE, Buffer.alloc(0)];

/** What an older DAEX kept in a project's data folder and now lives here, by the same names. `ade.yaml` is older still (`projectConfigCarryOver.ts`). */
const FILES_FROM_PROJECT_FOLDER = [
  "local.yaml",
  "local.secret.yaml",
  "ade.yaml",
  "new-lane-settings.json",
  "project-record.json",
  "account-settings-move.state.json",
  "automation-rules.state.json",
  "secrets/lane-template-secrets.json",
] as const;

const HOMES_DIR = "project-data";
const ABOUT_FILE = "project.json";
/** In a project's data folder. */
const PROJECT_KEYS_DIR = "project-keys";
const KEY_PATTERN = /^[0-9a-f]{32}$/;
/** Only the first open of a project takes the lock. The wait blocks the thread, so it stays far below the 30 s after which the brain counts as frozen. */
const LOCK_WAIT_MS = 10_000;

type About = {
  /** Where the project was when it was last opened. */
  root: string;
  /** The project folder on disk (`folderIdentity`); null where the file system cannot say. */
  folder: string | null;
  /** The key is in the project. Not so where it could not be written. */
  marked?: boolean;
};
type Home = { key: string; dir: string; about: About };

type Logger = {
  info(event: string, data: Record<string, unknown>): void;
  warn(event: string, data: Record<string, unknown>): void;
};

export type OpenProjectHomeOptions = {
  /** Whether this computer's project list had the project before this open. */
  known: boolean;
  machineDir?: string;
  logger?: Logger | null;
};

const homesDir = (machineDir: string): string => path.join(machineDir, HOMES_DIR);

function pathPointer(machineDir: string, root: string): string {
  const digest = createHash("sha256").update(pathKeyAcrossDataFolderMove(pathKey(path.resolve(root)))).digest("hex").slice(0, 24);
  return path.join(homesDir(machineDir), `${digest}.home`);
}

/** Null, or false, only when nothing is there. Any other error is no answer, and throws: a new folder must not take the place of one that cannot be read now. */
const ifThere = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
};
const readText = (filePath: string): string | null => ifThere(() => fs.readFileSync(filePath, "utf8"));
const isFile = (filePath: string): boolean => ifThere(() => fs.statSync(filePath).isFile()) ?? false;

function readHome(machineDir: string, key: string | null): Home | null {
  if (!key || !KEY_PATTERN.test(key)) return null;
  const dir = path.join(homesDir(machineDir), key);
  // Without it the folder was never finished: `project.json` is written last.
  const text = readText(path.join(dir, ABOUT_FILE));
  if (text === null) return null;
  let about: About | null = null;
  try {
    about = JSON.parse(text) as About | null;
  } catch {
    // Damaged. The settings are still there: the path or the key in the project names them, and the next open writes the file again.
  }
  return { key, dir, about: typeof about?.root === "string" ? about : { root: "", folder: null } };
}

function homeAtPath(machineDir: string, root: string): Home | null {
  const pointer = pathPointer(machineDir, root);
  const home = readHome(machineDir, readText(pointer)?.trim() ?? null);
  // The project was renamed since: this path is free for another one.
  return home && (!home.about.root || pathPointer(machineDir, home.about.root) === pointer) ? home : null;
}

/**
 * The folder of the project at `root`, or null when this computer has none
 * yet, or has only that of another project that was in this place before.
 * While the project's drive is away, the place alone says it. Makes nothing,
 * and never throws.
 */
export function findProjectHome(root: string, machineDir: string = resolveMachineAdeDir()): string | null {
  try {
    const home = homeAtPath(machineDir, root) ?? homeAtPath(machineDir, realpathIfExists(root));
    if (!home) return null;
    const isHere = !fs.existsSync(root) || isSameFolder(machineDir, root, home) || keysInProject(machineDir, root).includes(home.key);
    return isHere ? home.dir : null;
  } catch {
    return null;
  }
}

/** The project's `local.yaml`, or null when the project has no folder here yet. */
export function projectSettingsFile(root: string): string | null {
  const home = findProjectHome(root);
  return home && path.join(home, "local.yaml");
}

/**
 * The folder itself, whatever its name: its file number and time of creation.
 * A folder made later in the same place differs. Null where the file system
 * keeps no time of creation (Node then gives the time of the last change).
 */
function folderIdentity(root: string): string | null {
  try {
    const stat = fs.statSync(root, { bigint: true });
    return stat.birthtimeNs > 0n && stat.birthtimeNs !== stat.ctimeNs ? `${stat.ino}:${stat.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

function saveAbout(home: Home, about: About): Home {
  writeFileAtomic(path.join(home.dir, ABOUT_FILE), `${JSON.stringify(about, null, 2)}\n`, { mode: 0o600 });
  return { ...home, about };
}

/** `home` belongs to the project folder at `root` from now on. */
function settleAt(machineDir: string, root: string, home: Home, marked = home.about.marked): Home {
  const folder = folderIdentity(root);
  const settled = pathsEqual(home.about.root, root) && home.about.folder === folder && home.about.marked === marked
    ? home
    : saveAbout(home, { ...home.about, root, folder, marked });
  const pointer = pathPointer(machineDir, root);
  if (readText(pointer)?.trim() !== home.key) writeFileAtomic(pointer, `${home.key}\n`, { mode: 0o600 });
  return settled;
}

/**
 * Whether the folder at `root` is the one `home` was last opened for: a new
 * clone can be in the same place. Where one of the two is not known, the key
 * that DAEX left in the project says it.
 */
function isSameFolder(machineDir: string, root: string, home: Home): boolean {
  const folder = folderIdentity(root);
  return folder && home.about.folder
    ? home.about.folder === folder
    : !home.about.marked || keysInProject(machineDir, root).includes(home.key);
}

/** The home of this very folder: at its path, or by its identity when it was renamed. */
function homeOfFolder(machineDir: string, root: string): Home | null {
  const here = homeAtPath(machineDir, root);
  if (here && isSameFolder(machineDir, root, here)) return settleAt(machineDir, root, here);
  const folder = folderIdentity(root);
  if (!folder) return null;
  for (const key of ifThere(() => fs.readdirSync(homesDir(machineDir))) ?? []) {
    let home: Home | null = null;
    try {
      home = readHome(machineDir, key);
    } catch {
      // Not to be read now. If it is this project's, the key in the project says so.
    }
    if (home?.about.folder === folder) return settleAt(machineDir, root, home);
  }
  return null;
}

/** Whether the move of a cloud computer brought the project here: the computer it came from knew it (`registerProjectsCommand`). */
function cameWithComputer(machineDir: string, root: string): boolean {
  const roots = readText(path.join(homesDir(machineDir), MOVED_PROJECTS_FILE))?.split("\n") ?? [];
  return roots.some((line) => line !== "" && pathsEqual(line, root));
}

/**
 * The keys in the project's data folder that this computer has a folder for.
 * Only in the project itself: a data folder that is a link can lead to another
 * project's, and the keys there are that one's.
 */
function keysInProject(machineDir: string, root: string): string[] {
  const dir = path.join(resolveProjectAdeDir(root), PROJECT_KEYS_DIR);
  if (!isAtOwnPlace(root, dir)) return [];
  return (ifThere(() => fs.readdirSync(dir)) ?? []).filter((name) => readHome(machineDir, name));
}

/**
 * Leaves the key in the project, and says whether it is there. Without it, only
 * a copy or a restored backup starts with no settings. Writes only new files in
 * a folder of its own, never through a link that is there.
 */
function writeKeyInProject(root: string, key: string, replaced: string | null, logger: Logger | null): boolean {
  const dataDir = resolveProjectAdeDir(root);
  const dir = path.join(dataDir, PROJECT_KEYS_DIR);
  const mark = path.join(dir, key);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dataDir, { recursive: true });
      if (isAtOwnPlace(root, dataDir)) fs.mkdirSync(dir, { recursive: true });
    }
    if (!isAtOwnPlace(root, dir)) {
      logger?.warn("project_home.key_not_written", { root, reason: "not_in_the_project" });
      return false;
    }
    if (!fs.existsSync(mark)) {
      // Ignores itself too, also where an older DAEX writes the data folder's own list.
      writeFileAtomic(path.join(dir, ".gitignore"), "*\n", { renameOnly: true });
      fs.writeFileSync(mark, "", { flag: "wx" });
    }
    if (replaced) fs.rmSync(path.join(dir, replaced), { force: true });
    return true;
  } catch (error) {
    logger?.warn("project_home.key_not_written", { root, reason: (error as NodeJS.ErrnoException).code ?? null });
    return false;
  }
}

/**
 * The settings an older DAEX kept in this project's data folder. That DAEX
 * always made a database there: without one, this folder is not the project
 * that the list names. A file that cannot be read now throws, and nothing is
 * made: the next open starts again.
 */
function settingsFromProjectFolder(root: string, logger: Logger | null): Map<string, Buffer> {
  const dir = resolveProjectAdeDir(root);
  const isThatProject = isFile(path.join(dir, "ade.db"));
  // That DAEX took the settings of an `ade.yaml` it left in place already; a person can have removed some since.
  const tookAdeYaml = isFile(path.join(dir, "ade-yaml-imported"));
  const names = isThatProject
    ? FILES_FROM_PROJECT_FOLDER.filter((name) => isFile(path.join(dir, name)) && !(name === "ade.yaml" && tookAdeYaml))
    : [];
  const files = new Map<string, Buffer>(names.map((name) => [name, fs.readFileSync(path.join(dir, name))]));
  logger?.info("project_home.imported", { root, files: names });
  return isThatProject ? files : new Map([NEW_HERE]);
}

/** Everything in a project's folder here but `project.json`. */
function copySettings(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true, filter: (source) => path.relative(from, source) !== ABOUT_FILE });
}

/** Async counterpart to {@link copySettings} using `fs.promises.cp` off the event loop. */
async function copySettingsAsync(from: string, to: string): Promise<void> {
  await fs.promises.cp(from, to, { recursive: true, filter: (source) => path.relative(from, source) !== ABOUT_FILE });
}

async function removeStagedHomeDirAsync(machineDir: string, dir: string): Promise<void> {
  if (!isAtOwnPlace(machineDir, dir)) return;
  await fs.promises.rm(dir, { recursive: true, force: true });
}

async function stageHomeDirAsync(
  machineDir: string,
  files: ReadonlyMap<string, Buffer>,
  copyOf: Home | null,
): Promise<{ key: string; dir: string }> {
  const key = randomBytes(16).toString("hex");
  const dir = path.join(homesDir(machineDir), key);
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (copyOf) await copySettingsAsync(copyOf.dir, dir);
    for (const [name, content] of files) {
      await fs.promises.mkdir(path.dirname(path.join(dir, name)), { recursive: true, mode: 0o700 });
      writeFileAtomic(path.join(dir, name), content, { mode: 0o600 });
    }
    return { key, dir };
  } catch (error) {
    await removeStagedHomeDirAsync(machineDir, dir).catch(() => undefined);
    throw error;
  }
}

function finalizeHome(
  machineDir: string,
  root: string,
  key: string,
  dir: string,
  copyOfKey: string | null,
  logger: Logger | null,
): Home {
  // Last: a folder without it was never finished, and nothing reads it.
  const about: About = { root, folder: folderIdentity(root) };
  const home = saveAbout({ key, dir, about }, about);
  // Before the path names it: who finds it there also finds its key in the project.
  return settleAt(machineDir, root, home, writeKeyInProject(root, key, copyOfKey, logger));
}

function prepareProjectHomePlan(
  machineDir: string,
  root: string,
  options: OpenProjectHomeOptions,
  logger: Logger | null,
): { atPath: Home | null; key: string | null; files: Map<string, Buffer> } {
  // The project's drive can be slow: read it before the lock.
  const atPath = homeAtPath(machineDir, root);
  const keys = keysInProject(machineDir, root);
  const key = keys.find((candidate) => candidate === atPath?.key) ?? keys[0] ?? null;
  const known = options.known || cameWithComputer(machineDir, root);
  const files: Map<string, Buffer> = !atPath && !key && known
    ? settingsFromProjectFolder(root, logger)
    // A copy gets what the folder it is a copy of has.
    : new Map(key ? [] : [NEW_HERE]);
  return { atPath, key, files };
}

function createHome(machineDir: string, root: string, files: ReadonlyMap<string, Buffer>, copyOf: Home | null, logger: Logger | null): Home {
  const key = randomBytes(16).toString("hex");
  const dir = path.join(homesDir(machineDir), key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (copyOf) copySettings(copyOf.dir, dir);
  for (const [name, content] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true, mode: 0o700 });
    writeFileAtomic(path.join(dir, name), content, { mode: 0o600 });
  }
  // This took longer than another process waits for the lock, and that one made the project's folder meanwhile.
  const first = homeOfFolder(machineDir, root);
  if (first) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      logger?.warn("project_home.unused_not_removed", { root, code: (error as NodeJS.ErrnoException).code ?? null });
    }
    return first;
  }
  return finalizeHome(machineDir, root, key, dir, copyOf?.key ?? null, logger);
}

function withHomesLock<T>(machineDir: string, logger: Logger | null, task: () => T): T {
  try {
    return withExclusiveFileLockSync(path.join(homesDir(machineDir), ".lock"), task, { waitMs: LOCK_WAIT_MS, label: "the project settings" });
  } catch (error) {
    if (!(error instanceof ExclusiveFileLockTimeoutError)) throw error;
    // As the project list does: a holder that never lets go must not stop a project from opening.
    logger?.warn("project_home.lock_timeout", { machineDir });
    return task();
  }
}

/**
 * The folder of the project at `root`, found or made. Hosts call it through
 * `openLocalProjectHome`, and `ProjectRegistry.add` for a new project. Throws
 * when the project folder is not there: an unplugged drive must not leave a
 * folder without settings in its place.
 */
export function openProjectHome(root: string, options: OpenProjectHomeOptions): string {
  fs.statSync(root);
  const machineDir = options.machineDir ?? resolveMachineAdeDir();
  const logger = options.logger ?? null;
  const existing = homeOfFolder(machineDir, root);
  if (existing) {
    settleAt(machineDir, root, existing, writeKeyInProject(root, existing.key, null, logger));
    return existing.dir;
  }

  const { key, files } = prepareProjectHomePlan(machineDir, root, options, logger);

  return withHomesLock(machineDir, logger, () => {
    // Another process of DAEX opened the project meanwhile.
    const same = homeOfFolder(machineDir, root);
    if (same) return same;
    const now = homeAtPath(machineDir, root);
    if (now && now.key === key) return settleAt(machineDir, root, now);
    return createHome(machineDir, root, files, readHome(machineDir, key), logger);
  }).dir;
}

/**
 * Async counterpart to {@link openProjectHome} for background brain sweeps.
 * Stages any recursive settings copy off the event loop via `fs.promises.cp`
 * BEFORE acquiring the synchronous homes lock, so an in-process synchronous
 * `openProjectHome` caller can never deadlock waiting on `.lock`.
 */
export async function openProjectHomeAsync(root: string, options: OpenProjectHomeOptions): Promise<string> {
  await fs.promises.stat(root);
  const machineDir = options.machineDir ?? resolveMachineAdeDir();
  const logger = options.logger ?? null;
  const existing = homeOfFolder(machineDir, root);
  if (existing) {
    settleAt(machineDir, root, existing, writeKeyInProject(root, existing.key, null, logger));
    return existing.dir;
  }

  const { atPath, key, files } = prepareProjectHomePlan(machineDir, root, options, logger);
  const copyOf = atPath && atPath.key === key ? null : readHome(machineDir, key);
  const staged = atPath && atPath.key === key
    ? null
    : await stageHomeDirAsync(machineDir, files, copyOf);

  let usedStaged = false;
  let resolved: Home;
  try {
    resolved = withHomesLock(machineDir, logger, () => {
      const same = homeOfFolder(machineDir, root);
      if (same) return same;
      const now = homeAtPath(machineDir, root);
      if (now && now.key === key) return settleAt(machineDir, root, now);
      if (!staged) return createHome(machineDir, root, files, readHome(machineDir, key), logger);
      usedStaged = true;
      return finalizeHome(machineDir, root, staged.key, staged.dir, copyOf?.key ?? null, logger);
    });
  } catch (error) {
    if (staged && !usedStaged) {
      await removeStagedHomeDirAsync(machineDir, staged.dir).catch(() => undefined);
    }
    throw error;
  }

  if (staged && !usedStaged) {
    try {
      await removeStagedHomeDirAsync(machineDir, staged.dir);
    } catch (error) {
      logger?.warn("project_home.unused_not_removed", { root, code: (error as NodeJS.ErrnoException).code ?? null });
    }
  }
  return resolved.dir;
}

/** The project moved from one of `oldRoots` to `newRoot`; its folder here goes along. */
export function relocateProjectHome(oldRoots: readonly string[], newRoot: string, machineDir: string = resolveMachineAdeDir()): void {
  const home = oldRoots.map((root) => homeAtPath(machineDir, root)).find((found) => found !== null);
  if (home) settleAt(machineDir, newRoot, home);
}

/**
 * Brings the folder of the project at `root` over from another DAEX home
 * (`importStrandedSiblingList`). After an error, a second call starts again;
 * after it came over, a call changes nothing, also when the project moved since.
 */
export function copyProjectHomeFrom(otherMachineDir: string, root: string, machineDir: string): void {
  const home = homeAtPath(otherMachineDir, root);
  if (!home || homeAtPath(machineDir, root) || readHome(machineDir, home.key)) return;
  const dir = path.join(homesDir(machineDir), home.key);
  copySettings(home.dir, dir);
  fs.copyFileSync(pathPointer(otherMachineDir, root), pathPointer(machineDir, root));
  // Last, as in `createHome`: a copy that stopped halfway is no project's folder.
  saveAbout({ ...home, dir }, home.about);
}

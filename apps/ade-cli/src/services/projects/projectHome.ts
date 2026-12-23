import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  GIT_CONFIG_OVERRIDE_ARGS,
  GIT_ENGLISH_MESSAGES_ENV,
  GIT_HEADLESS_PROMPT_ENV,
  GIT_PROJECT_ENV,
  GIT_READ_ENV,
} from "../../../../desktop/src/main/services/git/gitReadEnv";
import { canonicalGitOriginUrl } from "../../../../desktop/src/main/services/github/githubSshAlias";
import { readGitOriginUrlFromConfigOrGit } from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import { YAML } from "../../../../desktop/src/main/services/shared/lazyPackages";
import { pathKey, pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { isRealDirectory, pathKeyAcrossDataFolderMove, resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import { MOVED_PROJECTS_FILE } from "../../../../account-directory/src/cloud/computerCommands";
import { ExclusiveFileLockTimeoutError, withExclusiveFileLockSync } from "../../lib/exclusiveFileLock";
import { resolveMachineAdeDir } from "./machineLayout";
import { readSavedProjectRoots } from "./projectMove/moveDatabase";
import { previousProjectRoots } from "./projectMove/movePreviousRoots";
import { realpathIfExists } from "./projectRoots";

/**
 * A project's folder in DAEX's own home on this computer. Its settings live
 * here, never in the project: a file that comes with a repository does nothing.
 *
 *   <DAEX home>/project-data/<key>/        `key`: 32 random hex digits
 *     project.json                         which folder on this computer it belongs to
 *     local.yaml, local.secret.yaml, …     the names they had in the project's data folder
 *   <DAEX home>/project-data/<path>.home   the key of the project at one path (a hash of it)
 *   <project>/.daex/project-keys/<key>     empty; goes along when the project folder is copied
 *
 * The key is random because a project's path, and so its id, changes. How a
 * project finds its folder again:
 * - the same folder on disk (its file number and its time of creation), also
 *   after a rename or a move on the same drive;
 * - the key in the project: a copy, a restored backup or a move to another
 *   drive. Another folder than the one the key belongs to gets a copy of the
 *   settings, as a copied project folder always had;
 * - the same path and the same origin (a new clone in the old place).
 *
 * Settings an older DAEX kept in the project come over once
 * (`settingsFromProjectFolder`). The old files stay for that older DAEX.
 */

const ACCOUNT_STATE_FILE = "account-settings-move.state.json";
/** What an older DAEX kept in a project's data folder and now lives here, by the same names. `ade.yaml` is older still (`projectConfigCarryOver.ts`). */
const FILES_FROM_PROJECT_FOLDER = [
  "local.yaml",
  "local.secret.yaml",
  "ade.yaml",
  "new-lane-settings.json",
  "project-record.json",
  ACCOUNT_STATE_FILE,
  "automation-rules.state.json",
  "secrets/lane-template-secrets.json",
] as const;

const HOMES_DIR = "project-data";
const ABOUT_FILE = "project.json";
/** In a project's data folder. */
export const PROJECT_KEYS_DIR = "project-keys";
const KEY_PATTERN = /^[0-9a-f]{32}$/;
const LOCK_WAIT_MS = 2_000;
const GIT_TIMEOUT_MS = 5_000;

type About = {
  version: 1;
  /** Where the project was when it was last opened. */
  root: string;
  /** The project folder on disk (`folderIdentity`); null where the file system cannot say. */
  folder: string | null;
  createdAt: string;
  /** The files that came from the project's data folder. */
  imported: string[];
  /** The import got no answer (git or the project's database); the next open tries again. */
  importPending?: true;
};
type Home = { key: string; dir: string; about: About };

type Logger = {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
};

export type OpenProjectHomeOptions = {
  /** The project's record in this computer's project list, from before this open; null when it had none. */
  known: { gitOriginUrl?: string | null } | null;
  machineDir?: string;
  logger?: Logger | null;
};

const homesDir = (machineDir: string): string => path.join(machineDir, HOMES_DIR);

function pathPointer(machineDir: string, root: string): string {
  const digest = createHash("sha256").update(pathKeyAcrossDataFolderMove(pathKey(path.resolve(root)))).digest("hex").slice(0, 24);
  return path.join(homesDir(machineDir), `${digest}.home`);
}

function readHome(machineDir: string, key: string | null): Home | null {
  if (!key || !KEY_PATTERN.test(key)) return null;
  const dir = path.join(homesDir(machineDir), key);
  try {
    const about = JSON.parse(fs.readFileSync(path.join(dir, ABOUT_FILE), "utf8")) as About;
    return about && typeof about === "object" ? { key, dir, about } : null;
  } catch {
    // Not there, or never finished: `project.json` is written last.
    return null;
  }
}

function homeAtPath(machineDir: string, root: string): Home | null {
  const pointer = pathPointer(machineDir, root);
  try {
    const home = readHome(machineDir, fs.readFileSync(pointer, "utf8").trim());
    // The project was renamed since: this path is free for another one.
    return home && pathPointer(machineDir, home.about.root) === pointer ? home : null;
  } catch {
    return null;
  }
}

/** The folder of the project at `root`, or null when this computer has none yet. Reads DAEX's home only. */
export function findProjectHome(root: string, machineDir: string = resolveMachineAdeDir()): string | null {
  return (homeAtPath(machineDir, root) ?? homeAtPath(machineDir, realpathIfExists(root)))?.dir ?? null;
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
function settleAt(machineDir: string, root: string, home: Home): Home {
  const folder = folderIdentity(root);
  const settled = pathsEqual(home.about.root, root) && home.about.folder === folder
    ? home
    : saveAbout(home, { ...home.about, root, folder });
  writeFileAtomic(pathPointer(machineDir, root), `${home.key}\n`, { mode: 0o600 });
  return settled;
}

/** The home of this very folder: at its path, or by its identity when it was renamed. */
function homeOfFolder(machineDir: string, root: string): Home | null {
  const folder = folderIdentity(root);
  if (!folder) return null;
  const here = homeAtPath(machineDir, root);
  if (here?.about.folder === folder) return here;
  let keys: string[];
  try {
    keys = fs.readdirSync(homesDir(machineDir));
  } catch {
    return null;
  }
  for (const key of keys) {
    const home = readHome(machineDir, key);
    if (home?.about.folder === folder) return settleAt(machineDir, root, home);
  }
  return null;
}

/** Whether the move of a cloud computer brought the project here: the computer it came from knew it (`registerProjectsCommand`). */
function cameWithComputer(machineDir: string, root: string): boolean {
  try {
    return fs.readFileSync(path.join(homesDir(machineDir), MOVED_PROJECTS_FILE), "utf8").split("\n").some((line) => line !== "" && pathsEqual(line, root));
  } catch {
    return false;
  }
}

/** Whether `dir` or a folder above it is a git checkout. */
function insideGitCheckout(dir: string): boolean {
  for (let current = dir; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/** Those of `names` in `dir` that no repository brought: git lists them as untracked, or there is no checkout. Null: git gave no answer. */
function untrackedHere(dir: string, names: readonly string[]): Set<string> | null {
  if (names.length === 0 || !insideGitCheckout(dir)) return new Set(names);
  const result = spawnSync("git", [
    ...GIT_CONFIG_OVERRIDE_ARGS,
    // Never read `dir` itself as a repository, with a config of its own.
    "-c", "safe.bareRepository=explicit",
    // A checkout another user of this computer owns: only its file list is read.
    "-c", "safe.directory=*",
    "-C", dir, "ls-files", "--others", "-z", "--", ...names,
  ], {
    encoding: "utf8",
    env: { ...process.env, ...GIT_PROJECT_ENV, ...GIT_READ_ENV, ...GIT_ENGLISH_MESSAGES_ENV, ...GIT_HEADLESS_PROMPT_ENV },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  return new Set(result.stdout.split("\0").filter(Boolean));
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** The files of `names` in the project's data folder that a repository did not bring. Null: no answer. */
function ownFilesInProject(root: string, names: readonly string[]): { dir: string; names: Set<string> } | null {
  const dataDir = resolveProjectAdeDir(root);
  const dir = realpathIfExists(dataDir);
  if (!isRealDirectory(dataDir)) {
    // A data folder on another disk, linked by the person. A link in the
    // repository can lead to another project's folder.
    const link = fs.existsSync(dataDir) ? untrackedHere(root, [path.basename(dataDir)]) : new Set<string>();
    if (!link) return null;
    if (!link.has(path.basename(dataDir))) return { dir, names: new Set() };
  }
  const present = names.filter((name) =>
    isFile(path.join(dir, name)) && (path.dirname(name) === "." || isRealDirectory(path.join(dir, path.dirname(name)))));
  const own = untrackedHere(dir, present);
  return own && { dir, names: own };
}

/** The keys in the project's data folder that this computer has a folder for. */
function keysInProject(machineDir: string, root: string): string[] {
  try {
    return fs.readdirSync(path.join(resolveProjectAdeDir(root), PROJECT_KEYS_DIR)).filter((name) => readHome(machineDir, name));
  } catch {
    return [];
  }
}

/** Leaves the key in the project. Without it, only a copy or a restored backup starts with no settings. */
function writeKeyInProject(root: string, key: string, replaced: string | null, logger: Logger | null): void {
  const dir = path.join(resolveProjectAdeDir(root), PROJECT_KEYS_DIR);
  if (!replaced && fs.existsSync(path.join(dir, key))) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Ignores itself too, also where an older DAEX writes the data folder's own list.
    fs.writeFileSync(path.join(dir, ".gitignore"), "*\n");
    fs.writeFileSync(path.join(dir, key), "");
    if (replaced) fs.rmSync(path.join(dir, replaced), { force: true });
  } catch (error) {
    logger?.warn("project_home.key_write_failed", { root, code: (error as NodeJS.ErrnoException).code ?? null });
  }
}

/**
 * More settings follow the account than that older DAEX knew, so all of them
 * are compared with the account's once more. Values that came from there are
 * marked in the same file, and stay as they are.
 */
function comparedOnceMore(state: Buffer): Buffer {
  try {
    return Buffer.from(JSON.stringify({ ...(JSON.parse(state.toString("utf8")) as object), moved: false }));
  } catch {
    return state;
  }
}

type Import = { files: Map<string, Buffer>; pending: boolean };
const NOTHING: Import = { files: new Map(), pending: false };

/**
 * The settings an older DAEX kept in this project's data folder. Only for a
 * project this computer had: its database names this folder (or the one it was
 * moved from), and git says that no file came with the repository.
 */
function settingsFromProjectFolder(root: string, logger: Logger | null): Import {
  const own = ownFilesInProject(root, [...FILES_FROM_PROJECT_FOLDER, "ade.db"]);
  if (!own) {
    logger?.warn("project_home.import_waits", { root, reason: "git" });
    return { ...NOTHING, pending: true };
  }
  const present = FILES_FROM_PROJECT_FOLDER.filter((name) => isFile(path.join(own.dir, name)));
  if (present.length === 0 || !own.names.has("ade.db")) return NOTHING;
  const savedRoots = readSavedProjectRoots(path.join(own.dir, "ade.db"));
  if (savedRoots.length === 0) {
    logger?.warn("project_home.import_waits", { root, reason: "database" });
    return { ...NOTHING, pending: true };
  }
  const names = [root, ...previousProjectRoots(root)];
  if (!savedRoots.some((saved) => names.some((name) => pathsEqual(name, saved)))) {
    logger?.info("project_home.import_skipped", { root, reason: "another_project" });
    return NOTHING;
  }
  const files = new Map<string, Buffer>();
  for (const name of present) if (own.names.has(name)) files.set(name, fs.readFileSync(path.join(own.dir, name)));
  const state = files.get(ACCOUNT_STATE_FILE);
  if (state) files.set(ACCOUNT_STATE_FILE, comparedOnceMore(state));
  const skipped = present.filter((name) => !files.has(name));
  logger?.info("project_home.imported", { root, files: [...files.keys()], ...(skipped.length ? { fromRepository: skipped } : {}) });
  return { files, pending: false };
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** `older` with each value `newer` sets in its place. */
function withNewer(older: unknown, newer: unknown): unknown {
  if (!isRecord(older) || !isRecord(newer)) return newer ?? older;
  const merged = { ...older };
  for (const [key, value] of Object.entries(newer)) merged[key] = withNewer(older[key], value);
  return merged;
}

function writeImport(dir: string, files: ReadonlyMap<string, Buffer>): string[] {
  const written: string[] = [];
  for (const [name, content] of files) {
    const target = path.join(dir, name);
    let next: Buffer | string = content;
    if (fs.existsSync(target)) {
      // A late import: what was saved here meanwhile stays.
      if (name !== "local.yaml") continue;
      next = YAML.stringify(withNewer(YAML.parse(content.toString("utf8")), YAML.parse(fs.readFileSync(target, "utf8"))), { indent: 2 });
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileAtomic(target, next, { mode: 0o600 });
    written.push(name);
  }
  return written;
}

function createHome(machineDir: string, root: string, imported: Import, copyOf: Home | null): Home {
  const key = randomBytes(16).toString("hex");
  const dir = path.join(homesDir(machineDir), key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (copyOf) fs.cpSync(copyOf.dir, dir, { recursive: true, filter: (source) => path.relative(copyOf.dir, source) !== ABOUT_FILE });
  const home: Home = {
    key,
    dir,
    about: {
      version: 1,
      root,
      folder: folderIdentity(root),
      createdAt: new Date().toISOString(),
      imported: copyOf ? copyOf.about.imported : writeImport(dir, imported.files),
      ...(imported.pending ? { importPending: true as const } : {}),
    },
  };
  // Last: a folder without it was never finished, and nothing reads it.
  return settleAt(machineDir, root, saveAbout(home, home.about));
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

/** The import of a home that got no answer when it was made. */
function finishImport(machineDir: string, root: string, home: Home, logger: Logger | null): Home {
  if (!home.about.importPending) return home;
  const late = settingsFromProjectFolder(root, logger);
  if (late.pending) return home;
  return withHomesLock(machineDir, logger, () => {
    const { importPending: _waited, ...about } = home.about;
    return saveAbout(home, { ...about, imported: [...about.imported, ...writeImport(home.dir, late.files)] });
  });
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
    writeKeyInProject(root, existing.key, null, logger);
    return finishImport(machineDir, root, existing, logger).dir;
  }

  // Everything slow (git, the project's drive) before the lock.
  const atPath = homeAtPath(machineDir, root);
  const keys = keysInProject(machineDir, root);
  const own = keys.length ? ownFilesInProject(root, keys.map((key) => `${PROJECT_KEYS_DIR}/${key}`)) : null;
  // With no answer from git the key counts: only this computer knows it.
  const key = keys.find((candidate) => !own || own.names.has(`${PROJECT_KEYS_DIR}/${candidate}`)) ?? null;
  const savedOrigin = options.known?.gitOriginUrl ?? null;
  const sameProject = atPath !== null
    && (atPath.key === key || (!key && savedOrigin !== null && savedOrigin === canonicalGitOriginUrl(readGitOriginUrlFromConfigOrGit(root))));
  const known = options.known !== null || cameWithComputer(machineDir, root);
  const imported = !atPath && !key && known ? settingsFromProjectFolder(root, logger) : NOTHING;

  const opened = withHomesLock(machineDir, logger, () => {
    const meanwhile = homeOfFolder(machineDir, root);
    if (meanwhile) return meanwhile;
    if (atPath && sameProject) return settleAt(machineDir, root, atPath);
    return createHome(machineDir, root, imported, readHome(machineDir, key));
  });
  writeKeyInProject(root, opened.key, key === opened.key ? null : key, logger);
  return (opened.key === atPath?.key ? finishImport(machineDir, root, opened, logger) : opened).dir;
}

/** The project moved from one of `oldRoots` to `newRoot`; its folder here goes along. */
export function relocateProjectHome(oldRoots: readonly string[], newRoot: string, machineDir: string = resolveMachineAdeDir()): void {
  const home = oldRoots.map((root) => homeAtPath(machineDir, root)).find((found) => found !== null);
  if (!home) return;
  settleAt(machineDir, newRoot, home);
  for (const root of oldRoots) if (!pathsEqual(root, newRoot)) fs.rmSync(pathPointer(machineDir, root), { force: true });
}

/** Brings the folder of the project at `root` over from another DAEX home (`importStrandedSiblingList`). */
export function copyProjectHomeFrom(otherMachineDir: string, root: string, machineDir: string): void {
  const home = homeAtPath(otherMachineDir, root);
  if (!home || homeAtPath(machineDir, root)) return;
  fs.cpSync(home.dir, path.join(homesDir(machineDir), home.key), { recursive: true });
  fs.copyFileSync(pathPointer(otherMachineDir, root), pathPointer(machineDir, root));
}

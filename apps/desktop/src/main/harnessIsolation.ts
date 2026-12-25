import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// The dev launcher (`scripts/dev-harness.mjs`) loads this file through Node's
// type stripping, so the imports need the source extension.
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { resolveElectronAppDataPath } from "./desktopUserDataPath.ts";
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { isReallyInside, pathsEqual } from "./services/shared/pathCompare.ts";
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { restoreNamedPipePath } from "../shared/namedPipePath.ts";

/**
 * Written in every folder a harness ran on. The launcher takes no named folder
 * without it unless it is empty. It also says which project outside that folder
 * the last launch passed these rules with (`HarnessApproval`).
 */
export const HARNESS_MARKER = "daex-dev-harness.json";
/** The launch an app belongs to. The launcher gives it to its own children only. */
export const HARNESS_LAUNCH_ID_NAME = "ADE_HARNESS_LAUNCH_ID";
/**
 * A project may hold a database only when a harness made it. While the launch
 * `launchId` runs, that is any database in the project: it started with none, or
 * with one of these. Afterwards it is only `databases`, each named by
 * `projectDatabaseIds`, so one that DAEX itself makes there later is a person's.
 */
export type HarnessApproval = {
  /** The project's real path. */
  approvedProjectRoot: string;
  databases: string[];
  /** Null once the launch is over. */
  launchId: string | null;
};
/**
 * The folders a launch writes to. Agent tools and compiled code do not follow
 * `ADE_HOME`: unnamed, they go beside the real home and in the real cache.
 */
const FOLDER_NAMES = ["ADE_HOME", "ADE_DESKTOP_USER_DATA_PATH", "ADE_TOOLS_ROOT", "ADE_COMPILE_CACHE_DIR"];
/** Where Node puts compiled code when it is set, in every process the app starts. */
const NODE_CACHE_NAME = "NODE_COMPILE_CACHE";
const SOCKET_NAMES = ["ADE_DEV_RUNTIME_SOCKET_PATH", "ADE_RUNTIME_SOCKET_PATH", "ADE_RPC_SOCKET_PATH", "ADE_RPC_URL", "ADE_DESKTOP_BRIDGE_SOCKET_PATH"];
/**
 * What an installed DAEX's brain and desktop listen on in Windows:
 * `ade-runtime-stable-<16 hex>` (`windowsPipeName` in the CLI's
 * `machineLayout.ts`), with a version after it for a second brain the app
 * starts. A dev launch's pipe holds a 12-digit hash and never looks like this.
 */
const INSTALLED_PIPE = /^ade-(?:runtime|desktop-bridge)-[a-z]+-[0-9a-f]{16}(?:-.+)?$/i;

/**
 * The name of the pipe `socket` leads to, or null for a file. Windows opens one
 * pipe by many spellings: either slash, `.` or `..` in the middle, dots at the
 * end, and this computer's name, `localhost` or an address where the `.` goes.
 */
function namedPipeOf(socket: string): string | null {
  const endpoint = path.win32.normalize(restoreNamedPipePath(socket));
  return /^\\\\[^\\]+\\pipe\\+(.+?)[\\. ]*$/i.exec(endpoint)?.[1] ?? null;
}

/** `.ade`, `.daex` and every home named after them: Alpha, first-run, dev machines, backups. */
const DATA_HOME_NAME = /^\.(?:ade|daex)/i;

/** The user's home as the OS knows it, and as the environment says it is. */
function currentHomeDirs(): string[] {
  const homes = [os.homedir()];
  try {
    homes.push(os.userInfo().homedir);
  } catch {
    // No account entry for this uid (a container): the environment's answer stands.
  }
  return [...new Set(homes.filter(Boolean))];
}

function existingDataHomes(homeDir: string): string[] {
  try {
    return fs.readdirSync(homeDir).filter((name) => DATA_HOME_NAME.test(name)).map((name) => path.join(homeDir, name));
  } catch {
    return [];
  }
}

function isSameFolder(a: string, b: string): boolean {
  return isReallyInside(a, b) && isReallyInside(b, a);
}

function databasesIn(dir: string): string[] {
  return [".ade", ".daex"].map((name) => path.join(dir, name, "ade.db")).filter((file) => fs.existsSync(file));
}

/** One file, whatever path leads to it. Another at the same path, a copy too, is not it. */
function fileId(file: string): string | null {
  try {
    const { dev, ino, birthtimeNs } = fs.statSync(file, { bigint: true });
    return `${dev}:${ino}:${birthtimeNs}`;
  } catch {
    return null;
  }
}

/** The databases DAEX keeps in `project` itself, for `HarnessApproval`. */
export function projectDatabaseIds(project: string): string[] {
  return [...new Set(databasesIn(project).flatMap((file) => fileId(file) ?? []))];
}

/** `target` and each folder above it. */
function withParents(target: string): string[] {
  const chain = [target];
  for (let dir = path.dirname(target); dir !== chain[chain.length - 1]; dir = path.dirname(dir)) chain.push(dir);
  return chain;
}

function isDanglingLink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink() && !fs.existsSync(target);
  } catch {
    return false;
  }
}

/**
 * DAEX's own folder in the user's cache folder: compiled code, and on Windows
 * the agent tools too. Twin: `compileCacheDir` in electron.cjs.
 */
function daexCacheFolder(homeDir: string, env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") return path.join(env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"), "ADE");
  if (process.platform === "darwin") return path.join(homeDir, "Library", "Caches", "ADE");
  return path.join(env.XDG_CACHE_HOME || path.join(homeDir, ".cache"), "ade");
}

/** Folders outside a DAEX home that hold a person's DAEX state. */
type SharedFolders = { appData: readonly string[]; caches: readonly string[] };

/** Why `folder` is not a scratch folder, or null. Links and junctions count as the folder they lead to. */
function realStateReason(folder: string, homeDirs: readonly string[], shared: SharedFolders): string | null {
  const chain = withParents(folder);
  const dangling = chain.find(isDanglingLink);
  if (dangling) return `${dangling} is a link that leads nowhere yet`;
  for (const homeDir of homeDirs) {
    // A home that does not exist yet (`~/.daex-alpha`) is still a real home.
    const named = chain.find((dir) => DATA_HOME_NAME.test(path.basename(dir)) && isSameFolder(path.dirname(dir), homeDir));
    if (named) return `it is in ${named}`;
    const home = existingDataHomes(homeDir).find((dir) => isReallyInside(folder, dir) || isReallyInside(dir, folder));
    if (home) return `it is in, or holds, ${home}`;
  }
  const overlaps = (dir: string): boolean => isReallyInside(folder, dir) || isReallyInside(dir, folder);
  // Every real desktop profile (`ade-desktop`, `-dev`, `-dev-<lane>`, `-alpha`) is a folder in one of these,
  // and the home folder holds one.
  const appData = shared.appData.find(overlaps);
  if (appData) return `it is in, or holds, the app data folder ${appData}`;
  const cache = shared.caches.find(overlaps);
  return cache ? `it is in, or holds, the DAEX cache folder ${cache}` : null;
}

/** The checkout, and the project whose `.ade/worktrees` it is a lane of. */
function checkoutFolders(checkoutRoot: string): string[] {
  const owners = withParents(checkoutRoot)
    .filter((dir) => path.basename(dir) === "worktrees" && /^\.(?:ade|daex)$/i.test(path.basename(path.dirname(dir))))
    .map((dir) => path.dirname(path.dirname(dir)));
  return [checkoutRoot, ...owners];
}

/** The work tree and the shared `.git` folder Git uses in `folder`, whatever a hook or a shell set in the environment. */
function gitFolders(folder: string): string[] {
  return execFileSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], {
    cwd: folder,
    encoding: "utf8",
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
    windowsHide: true,
  }).split(/\r?\n/).filter(Boolean);
}

/**
 * The rules for a `--harness` launch: its folders, project and sockets are all
 * scratch, or this throws.
 *
 * The harness skips the sign-in screen and the questions asked before a quit,
 * so it must never run on a person's own state. Every folder has to be named
 * outright, and none may be, hold, or lead into a real DAEX home, DAEX's cache
 * folder, Electron's app data folder or the DAEX checkout. A project is also
 * refused when DAEX already keeps a database for it or for anything around it;
 * one a harness made in the project itself does not count (see
 * `HarnessApproval`). The launcher, the boot shim and `main.ts` all ask, so a
 * launch that skips one meets the next.
 */
export function assertHarnessIsolationPaths(args: {
  env: NodeJS.ProcessEnv;
  /** The DAEX checkout the caller runs from. */
  checkoutRoot: string;
  /** Electron's own `appData`, checked beside where this platform keeps it. */
  appDataPath?: string;
  homeDirs?: readonly string[];
}): { adeHome: string; userDataPath: string } {
  const homeDirs = args.homeDirs ?? currentHomeDirs();
  // Also without the environment's say, which can point either elsewhere.
  const perUser = (resolve: (homeDir: string, env: NodeJS.ProcessEnv) => string): string[] =>
    homeDirs.flatMap((homeDir) => [{}, process.env].map((env) => resolve(homeDir, env)));
  const shared: SharedFolders = {
    appData: [
      ...perUser((homeDir, env) => resolveElectronAppDataPath({ platform: process.platform, env, homeDir })),
      ...(args.appDataPath ? [args.appDataPath] : []),
    ],
    caches: perUser(daexCacheFolder),
  };
  const checkouts = checkoutFolders(path.resolve(args.checkoutRoot));
  // The boot shim asks before `DAEX_X` is folded into `ADE_X`, and either may win, so each has to pass.
  const valuesOf = (name: string): string[] =>
    [args.env[name], args.env[name.replace(/^ADE_/, "DAEX_")]].flatMap((value) => value?.trim() || []);
  const refuseIf = (name: string, value: string, reason: string | null): void => {
    if (reason) throw new Error(`Harness mode refuses ${name}=${value}: ${reason}.`);
  };
  const folderReason = (folder: string): string | null => {
    const checkout = checkouts.find((dir) => isReallyInside(folder, dir) || isReallyInside(dir, folder));
    return checkout ? `it is in, or holds, the DAEX checkout ${checkout}` : realStateReason(folder, homeDirs, shared);
  };
  const scratchFolders = (name: string): string[] => valuesOf(name).map((value) => {
    if (!path.isAbsolute(value)) throw new Error(`Harness mode needs ${name} to be a full path, not ${value}.`);
    const folder = path.resolve(value);
    refuseIf(name, folder, folderReason(folder));
    return folder;
  });

  const [[adeHome], [userDataPath]] = FOLDER_NAMES.map((name) => {
    const folders = scratchFolders(name);
    if (folders.length === 0) throw new Error(`Harness mode needs ${name} set to a scratch folder.`);
    return folders;
  });

  scratchFolders(NODE_CACHE_NAME);

  for (const project of scratchFolders("ADE_PROJECT_ROOT")) {
    refuseIf("ADE_PROJECT_ROOT", project, projectReason(project, {
      scratchRoot: path.dirname(adeHome),
      launchId: args.env[HARNESS_LAUNCH_ID_NAME],
      homeDirs,
      folderReason,
    }));
  }

  for (const name of SOCKET_NAMES) {
    for (const socket of valuesOf(name)) {
      if (/^tcp:\/\//i.test(socket)) continue;
      const pipe = namedPipeOf(socket);
      if (pipe && INSTALLED_PIPE.test(pipe)) refuseIf(name, socket, "it is the pipe of an installed DAEX");
      // Off Windows `//host/pipe/x` is a file. A pipe is never looked at as one: that would open it.
      const isFile = !pipe || (process.platform !== "win32" && socket.startsWith("/"));
      if (isFile) refuseIf(name, socket, realStateReason(path.resolve(socket), homeDirs, shared));
    }
  }
  return { adeHome, userDataPath };
}

/**
 * Whether a harness made the database `file` in `project`. The app asks on every
 * restart, when the launch has made one, and the launcher on the next launch. A
 * path that now leads somewhere else is not the approved project any more.
 */
function databaseCheck(project: string, scratchRoot: string, launchId: string | undefined): (file: string) => boolean {
  try {
    const { approvedProjectRoot, databases, launchId: running } =
      JSON.parse(fs.readFileSync(path.join(scratchRoot, HARNESS_MARKER), "utf8")) as Partial<HarnessApproval>;
    if (typeof approvedProjectRoot !== "string" || !path.isAbsolute(approvedProjectRoot)) return () => false;
    if (!pathsEqual(fs.realpathSync.native(approvedProjectRoot), approvedProjectRoot)) return () => false;
    // The project asked for has to be that one, not a folder in it: the database would be above that.
    if (!isSameFolder(project, approvedProjectRoot)) return () => false;
    if (launchId && launchId === running) return () => true;
    return (file) => {
      const id = fileId(file);
      return id !== null && Array.isArray(databases) && databases.includes(id);
    };
  } catch {
    return () => false;
  }
}

/** Why a project may hold a person's work, or null. `folderReason` has already passed the folder itself. */
function projectReason(
  project: string,
  { scratchRoot, launchId, homeDirs, folderReason }: {
    scratchRoot: string;
    launchId: string | undefined;
    homeDirs: readonly string[];
    folderReason: (folder: string) => string | null;
  },
): string | null {
  if (!fs.existsSync(project)) return "it does not exist";
  const places = [project, fs.realpathSync.native(project)];
  if (places.flatMap(withParents).some((dir) => fs.existsSync(path.join(dir, ".git")))) {
    let fromGit: string[];
    try {
      fromGit = gitFolders(project);
    } catch {
      return "it is in a Git checkout that Git could not read, so its main folder is unknown";
    }
    // DAEX opens the project a worktree belongs to, wherever that is.
    for (const folder of fromGit) {
      const reason = folderReason(folder);
      if (reason) return `Git keeps it at ${folder}, and ${reason}`;
    }
    places.push(...fromGit);
  }
  // What a harness made is in the folder that holds its home and its marker.
  const isHarnessRoot = fs.existsSync(path.join(scratchRoot, HARNESS_MARKER));
  const isHarnessMade = isHarnessRoot ? databaseCheck(project, scratchRoot, launchId) : () => false;
  // Every folder above it as well: the project of a plain subfolder, and of a lane in `.ade/worktrees`.
  for (const dir of new Set(places.flatMap(withParents))) {
    // The database in a person's home folder is DAEX's own, and temp folders are under it on Windows.
    if (homeDirs.some((homeDir) => isSameFolder(dir, homeDir))) continue;
    if (isHarnessRoot && isReallyInside(dir, scratchRoot)) continue;
    // The project's own folder only: a database above it was there before, or is somebody else's.
    const database = databasesIn(dir).find((file) => !(isSameFolder(dir, project) && isHarnessMade(file)));
    if (database) return `DAEX already keeps a database for it (${database}). Use a throwaway copy, or one inside --harness-root to open it again later`;
  }
  return null;
}

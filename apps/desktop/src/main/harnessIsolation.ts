import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// The dev launcher (`scripts/dev-harness.mjs`) loads this file through Node's
// type stripping, so the imports need the source extension.
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { resolveElectronAppDataPath } from "./desktopUserDataPath.ts";
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { isReallyInside } from "./services/shared/pathCompare.ts";

/** Written in every folder a harness ran on. The launcher takes no named folder without it unless it is empty. */
export const HARNESS_MARKER = "daex-dev-harness.json";
/**
 * The folders a launch writes to. Agent tools and compiled code do not follow
 * `ADE_HOME`: unnamed, they go beside the real home and in the real cache.
 */
const FOLDER_NAMES = ["ADE_HOME", "ADE_DESKTOP_USER_DATA_PATH", "ADE_TOOLS_ROOT", "ADE_COMPILE_CACHE_DIR"];
const SOCKET_NAMES = ["ADE_DEV_RUNTIME_SOCKET_PATH", "ADE_RUNTIME_SOCKET_PATH", "ADE_RPC_SOCKET_PATH", "ADE_DESKTOP_BRIDGE_SOCKET_PATH"];
/**
 * What an installed DAEX's brain and desktop listen on in Windows:
 * `ade-runtime-stable-<16 hex>` (`windowsPipeName` in the CLI's
 * `machineLayout.ts`), with a version after it for a second brain the app
 * starts. A dev launch's pipe holds a 12-digit hash and never looks like this.
 */
const INSTALLED_PIPE = /^ade-(?:runtime|desktop-bridge)-[a-z]+-[0-9a-f]{16}(?:-.+)?$/i;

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

/** Why `folder` is not a scratch folder, or null. Links and junctions count as the folder they lead to. */
function realStateReason(folder: string, homeDirs: readonly string[], appDataPaths: readonly string[]): string | null {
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
  // Every real desktop profile (`ade-desktop`, `-dev`, `-dev-<lane>`, `-alpha`) is a folder in one of these,
  // and the home folder holds one.
  const appData = appDataPaths.find((dir) => isReallyInside(folder, dir) || isReallyInside(dir, folder));
  return appData ? `it is in, or holds, the app data folder ${appData}` : null;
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
 * outright, and none may be, hold, or lead into a real DAEX home, Electron's
 * app data folder or the DAEX checkout. A project is also refused when DAEX
 * already keeps a database for it or for anything around it. The launcher, the
 * boot shim and `main.ts` all ask, so a launch that skips one meets the next.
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
  // Also without the environment's say, which can point `appData` elsewhere.
  const appDataPaths = homeDirs.flatMap((homeDir) => [{}, process.env].map((env) =>
    resolveElectronAppDataPath({ platform: process.platform, env, homeDir })));
  if (args.appDataPath) appDataPaths.push(args.appDataPath);
  const checkouts = checkoutFolders(path.resolve(args.checkoutRoot));
  // The boot shim asks before `DAEX_X` is folded into `ADE_X`, and either may win, so each has to pass.
  const valuesOf = (name: string): string[] =>
    [args.env[name], args.env[name.replace(/^ADE_/, "DAEX_")]].flatMap((value) => value?.trim() || []);
  const refuseIf = (name: string, value: string, reason: string | null): void => {
    if (reason) throw new Error(`Harness mode refuses ${name}=${value}: ${reason}.`);
  };
  const folderReason = (folder: string): string | null => {
    const checkout = checkouts.find((dir) => isReallyInside(folder, dir) || isReallyInside(dir, folder));
    return checkout ? `it is in, or holds, the DAEX checkout ${checkout}` : realStateReason(folder, homeDirs, appDataPaths);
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

  for (const project of scratchFolders("ADE_PROJECT_ROOT")) {
    refuseIf("ADE_PROJECT_ROOT", project, projectReason(project, path.dirname(adeHome), homeDirs, folderReason));
  }

  for (const name of SOCKET_NAMES) {
    for (const socket of valuesOf(name)) {
      if (/^tcp:\/\//i.test(socket)) continue;
      const pipe = /^[\\/]{2}[.?][\\/]pipe[\\/]+(.+)$/i.exec(socket)?.[1];
      refuseIf(name, socket, pipe
        ? INSTALLED_PIPE.test(pipe) ? "it is the pipe of an installed DAEX" : null
        : realStateReason(path.resolve(socket), homeDirs, appDataPaths));
    }
  }
  return { adeHome, userDataPath };
}

/** Why a project may hold a person's work, or null. `folderReason` has already passed the folder itself. */
function projectReason(
  project: string,
  scratchRoot: string,
  homeDirs: readonly string[],
  folderReason: (folder: string) => string | null,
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
  // Every folder above it as well: the project of a plain subfolder, and of a lane in `.ade/worktrees`.
  for (const dir of new Set(places.flatMap(withParents))) {
    // The database in a person's home folder is DAEX's own, and temp folders are under it on Windows.
    if (homeDirs.some((homeDir) => isSameFolder(dir, homeDir))) continue;
    if (isHarnessRoot && isReallyInside(dir, scratchRoot)) continue;
    const database = [".ade", ".daex"].map((name) => path.join(dir, name, "ade.db")).find((file) => fs.existsSync(file));
    if (database) return `DAEX already keeps a database for it (${database}). Use a throwaway copy, or one inside --harness-root to open it again later`;
  }
  return null;
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// The dev launcher (`scripts/dev-harness.mjs`) loads this file through Node's
// type stripping, so the imports need the source extension.
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { resolveElectronAppDataPath } from "./desktopUserDataPath.ts";
// @ts-expect-error TS5097: the strip-types loader requires the source extension.
import { isReallyInside } from "./services/shared/pathCompare.ts";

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

/**
 * The scratch folders a `--harness` launch runs on, or an error.
 *
 * The harness skips the sign-in screen and the questions asked before a quit,
 * so it must never run on a person's own state. Both folders have to be named
 * outright, and neither may be, hold, or lead into a real DAEX home or
 * Electron's app data folder. The launcher and `main.ts` both ask.
 */
export function assertHarnessIsolationPaths(args: {
  env: NodeJS.ProcessEnv;
  /** Electron's own `appData`, checked beside where this platform keeps it. */
  appDataPath?: string;
  homeDirs?: readonly string[];
}): { adeHome: string; userDataPath: string } {
  const homeDirs = args.homeDirs ?? currentHomeDirs();
  // Also without the environment's say, which can point `appData` elsewhere.
  const appDataPaths = homeDirs.flatMap((homeDir) => [{}, process.env].map((env) =>
    resolveElectronAppDataPath({ platform: process.platform, env, homeDir })));
  if (args.appDataPath) appDataPaths.push(args.appDataPath);
  const scratchFolder = (name: string): string => {
    const value = args.env[name]?.trim();
    if (!value) throw new Error(`Harness mode needs ${name} set to a scratch folder.`);
    if (!path.isAbsolute(value)) throw new Error(`Harness mode needs ${name} to be a full path, not ${value}.`);
    const folder = path.resolve(value);
    const reason = realStateReason(folder, homeDirs, appDataPaths);
    if (reason) throw new Error(`Harness mode refuses ${name}=${folder}: ${reason}.`);
    return folder;
  };
  return { adeHome: scratchFolder("ADE_HOME"), userDataPath: scratchFolder("ADE_DESKTOP_USER_DATA_PATH") };
}

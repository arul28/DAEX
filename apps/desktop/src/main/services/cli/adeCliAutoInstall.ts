import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { isPathInside, pathsEqual } from "../shared/pathCompare";
import { defaultHomeSpellings } from "../../../shared/adeDirNames";
import type { AdeCliAutoInstall, GlobalState } from "../state/globalState";
import { runningAppImagePath } from "../native/runningAppImage";
import { resolveWindowsChannelAdeHome, type createAdeCliService } from "./adeCliService";
import {
  cleanupWindowsCliLauncherLeftovers,
  isWindowsCliLauncherBinaryCurrent,
  readAdeLaunchFile,
  resolveWindowsCliLauncherSource,
} from "./windowsCliLauncher";

/**
 * Installing the app is the opt-in for the `ade` command, exactly as running
 * `curl -fsSL https://daex.dev/install.sh | sh` is. The DMG has no
 * install-time hook (drag-and-drop copies a bundle; no code runs) and this app
 * has no onboarding flow, so app startup is the only chance to make the command
 * exist for a user who never opens Settings and never learns it is there.
 *
 * It writes to the user's shell profile, so it is deliberately timid:
 *
 * - It never runs when `ade` already resolves on the user's PATH. Homebrew,
 *   `install.sh`'s `~/.ade/bin/ade`, and a hand-made symlink all count; ADE must
 *   not shadow or clobber an install it does not own.
 * - It runs once ever, not once per launch, via a marker in the global state
 *   file. Deleting the binary or stripping the PATH line afterwards is a
 *   deliberate act and must not be silently undone on the next launch.
 * - It only marks a machine settled once it knows the outcome. A build that
 *   shipped without the installer leaves no marker, so an update self-heals.
 *
 * Failure is silent and non-fatal: this is a convenience and must never block
 * or error app startup. The Settings card remains the surface a user reads and
 * the way to repair or reinstall.
 *
 * `daex` is the command's name now and `ade` its permanent alias. A fresh
 * install writes both. A machine settled before `daex` existed gets its
 * `daex` from `ensureDaexAlias`, and only when the `ade` in the install
 * folder is one this app wrote and no `daex` sits beside it: the installer is
 * re-run, at most once per app version and without touching a shell profile
 * or the user PATH, which rewrites `ade` as it was and adds `daex` beside it.
 * Homebrew and install.sh add `daex` themselves.
 */

export type AdeCliAutoInstallOutcome =
  /** Turned off for this process (used by tests and packaging smokes). */
  | "disabled"
  /** A previous launch already settled this machine. */
  | "already-settled"
  /** Some other install already owns `ade` on the user's PATH. */
  | "already-available"
  /** This build cannot install it (no packaged installer / no local build). */
  | "unavailable"
  | "installed"
  | "failed";

type AdeCliAutoInstallArgs = {
  adeCli: Pick<ReturnType<typeof createAdeCliService>, "getStatus" | "installForUser">;
  logger: Logger;
  readState: () => GlobalState;
  writeState: (state: GlobalState) => void;
  /** This app's version: the `daex` step runs the installer at most once per version. */
  appVersion: string;
  /**
   * A file the Windows installer leaves when an update could neither refresh
   * nor restore ADE's own `ade` shim (`windows-install-setup.ps1`). Its presence
   * overrides the run-once marker: the shim may be half-written, so it is
   * rewritten, and the file is removed only once that succeeds.
   */
  repairRequestPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => Date;
};

/**
 * An AppImage's `ade` is a shim that names the image file, and that file moves
 * when the user moves it and on every update, which renames it to the new
 * version. The running image re-points a shim of its own kind and nothing else.
 */
function appImageShimNamesAnotherFile(shimPath: string, appImage: string): boolean {
  let shim: string;
  try {
    shim = fs.readFileSync(shimPath, "utf8");
  } catch {
    return false;
  }
  return shim.includes("ADE_APPIMAGE_CLI=1") && !shim.includes(`'${appImage.replace(/'/g, "'\\''")}'`);
}

function readPackagedChannelFromCliDir(cliDir: string): string {
  try {
    return fs.readFileSync(path.join(cliDir, "channel"), "utf8").trim().toLowerCase();
  } catch {
    return "";
  }
}

function readPackagedChannel(binDir: string): string {
  return readPackagedChannelFromCliDir(path.join(binDir, ".."));
}

function windowsLaunchPathForShim(shimPath: string): string {
  return shimPath.replace(/\.cmd$/i, ".launch");
}

function windowsExePathForShim(shimPath: string): string {
  return shimPath.replace(/\.cmd$/i, ".exe");
}

/**
 * Before the fix, a Windows Alpha build ran `install-path.cmd` with no target,
 * which wrote the Stable `ade.cmd` and `daex.cmd` running the Alpha wrapper, so
 * a person's `ade` reached the Alpha brain. Stable repairs its own names: true
 * when the shim at `shimPath` (or its sibling `.launch` file) runs another
 * install's `ade-cli` whose packaged channel differs from this install's. A
 * shim that runs a moved or removed install of the same channel, or a file
 * another tool wrote, is left as it is.
 */
function windowsShimRunsAnotherChannel(
  shimPath: string,
  ownBinDir: string | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32" || !ownBinDir) return false;
  const ownChannel = readPackagedChannel(ownBinDir);
  const ownCliDir = path.resolve(ownBinDir, "..");
  const launch = readAdeLaunchFile(windowsLaunchPathForShim(shimPath));
  const launchEntry = launch?.args[0]?.trim();
  if (launchEntry) {
    const launchCliDir = path.dirname(launchEntry);
    if (!pathsEqual(path.resolve(launchCliDir), ownCliDir, platform) && fs.existsSync(launchCliDir)) {
      if (readPackagedChannelFromCliDir(launchCliDir) !== ownChannel) return true;
    }
  }
  let shim: string;
  try {
    if (fs.statSync(shimPath).size > 64 * 1024) return false;
    shim = fs.readFileSync(shimPath, "utf8");
  } catch {
    return false;
  }
  const target = /"([^"\r\n]*[\\/]ade-cli[\\/]bin[\\/][^"\\/\r\n]+)"/i.exec(shim)?.[1];
  if (!target) return false;
  const targetBinDir = path.dirname(target);
  if (pathsEqual(path.resolve(targetBinDir), path.resolve(ownBinDir), platform)) return false;
  if (!fs.existsSync(targetBinDir)) return false;
  return readPackagedChannel(targetBinDir) !== ownChannel;
}

function isSameFile(first: string, second: string): boolean {
  try {
    return fs.realpathSync(first) === fs.realpathSync(second);
  } catch {
    return first === second;
  }
}

export async function runAdeCliAutoInstall(
  args: AdeCliAutoInstallArgs,
): Promise<AdeCliAutoInstallOutcome> {
  try {
    return await attemptAdeCliAutoInstall(args);
  } catch (error) {
    // Nothing here is allowed to reach startup. `installForUser` already
    // resolves its own failures, so a throw means something unexpected — say so
    // once, at warn, and leave the machine unsettled so an update can retry.
    args.logger.warn("ade_cli.auto_install_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}

/**
 * True when this launch is isolated (custom `ADE_HOME` / `DAEX_HOME`, test
 * machine flag, or a macOS `.app` running from a scratch/temp location outside
 * `/Applications` and `~/Applications`). Such launches must never overwrite
 * the user's global `~/.local/bin/ade` or `~/.local/bin/daex` shims.
 */
function isIsolatedOrScratchLaunch(
  env: NodeJS.ProcessEnv,
  bundledBinDir: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.ADE_DEV_TEST_MACHINE === "1" || env.DAEX_DEV_TEST_MACHINE === "1") return true;
  const customHome = (env.ADE_HOME ?? env.DAEX_HOME ?? "").trim();
  if (customHome) {
    const channel = env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase() || null;
    const defaultSpellings = defaultHomeSpellings(channel, os.homedir());
    const resolvedCustom = path.resolve(customHome);
    if (!defaultSpellings.some((spelling) => pathsEqual(resolvedCustom, path.resolve(spelling), platform))) {
      return true;
    }
  }
  if (bundledBinDir) {
    const normalized = path.resolve(bundledBinDir).replace(/\\/g, "/");
    if (/(?:^|\/)(?:scratch|ade-test-home-[^/]+)(?:\/|$)/i.test(normalized)) {
      return true;
    }
    if (platform === "darwin") {
      const appMatch = /^(.*?\/[^/]+\.app)(?:\/|$)/i.exec(normalized);
      if (appMatch) {
        const appBundlePath = appMatch[1]!;
        const systemApps = "/Applications";
        const userApps = path.join(os.homedir(), "Applications");
        if (!isPathInside(appBundlePath, systemApps, platform) && !isPathInside(appBundlePath, userApps, platform)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** True when `filePath` exists and (if it is a symlink) resolves to an existing target. */
function targetPathResolvesToLiveFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

async function attemptAdeCliAutoInstall(
  args: AdeCliAutoInstallArgs,
): Promise<AdeCliAutoInstallOutcome> {
  const env = args.env ?? process.env;
  const platform = args.platform ?? process.platform;
  if (env.ADE_DISABLE_CLI_AUTO_INSTALL === "1") return "disabled";
  if (isIsolatedOrScratchLaunch(env, null, platform)) return "disabled";

  const repairRequested = args.repairRequestPath != null && fs.existsSync(args.repairRequestPath);
  const appImage = runningAppImagePath(env);
  let cachedStatus: Awaited<ReturnType<AdeCliAutoInstallArgs["adeCli"]["getStatus"]>> | null = null;
  const readStatus = async () => {
    cachedStatus ??= await args.adeCli.getStatus();
    return cachedStatus;
  };
  let staleAppImageShim = false;
  let foreignChannelShim = false;
  if (appImage != null || platform === "win32") {
    const {
      command,
      aliasCommand,
      terminalCommandPath,
      installTargetPath,
      bundledBinDir,
      installAvailable,
    } = await readStatus();
    if (isIsolatedOrScratchLaunch(env, bundledBinDir, platform)) return "disabled";
    if (platform === "win32") {
      // Sweep any `<command>.exe.old.*` / `<command>.launch.old.*` leftovers
      // from an earlier upgrade that swapped a running launcher aside.
      const ownNames = [command, ...(aliasCommand ? [aliasCommand] : [])];
      cleanupWindowsCliLauncherLeftovers(path.dirname(installTargetPath), ownNames);
    }
    if (appImage != null) {
      // Another `ade` first on PATH is the user's choice; installing would reorder it.
      staleAppImageShim = (terminalCommandPath == null || isSameFile(terminalCommandPath, installTargetPath))
        && appImageShimNamesAnotherFile(installTargetPath, appImage);
    }
    foreignChannelShim = installAvailable && windowsShimRunsAnotherChannel(installTargetPath, bundledBinDir, platform);
    if (foreignChannelShim) {
      args.logger.info("ade_cli.foreign_channel_shim_repair", { installTargetPath });
    }
  }
  const repair = repairRequested || staleAppImageShim || foreignChannelShim;
  const state = args.readState();
  if (state.adeCliAutoInstall && !repair) {
    const aliasResult = await ensureDaexAlias(args, state.adeCliAutoInstall, readStatus);
    if (aliasResult === "disabled") return "disabled";
    if (platform === "win32") {
      await ensureWindowsTerminalLauncher(args, readStatus);
    }
    return "already-settled";
  }

  const settle = (marker: AdeCliAutoInstall): void => {
    // Re-read: the state file is shared with the rest of main, and this task is
    // deliberately deferred, so anything could have written it meanwhile.
    args.writeState({ ...args.readState(), adeCliAutoInstall: marker });
    if (repairRequested && args.repairRequestPath) {
      fs.rmSync(args.repairRequestPath, { force: true });
    }
  };
  const completedAt = (args.now ?? (() => new Date()))().toISOString();

  const status = await readStatus();
  if (isIsolatedOrScratchLaunch(env, status.bundledBinDir, platform)) {
    args.logger.debug("ade_cli.auto_install_skipped", {
      command: status.command,
      reason: "isolated_or_scratch_bundle",
      bundledBinDir: status.bundledBinDir,
    });
    return "disabled";
  }
  // A half-written shim still resolves on PATH, so a repair skips this check.
  // Also check `installTargetPath` directly: a GUI `.app` on macOS often lacks
  // `~/.local/bin` on its inherited PATH even when a live shim is already there.
  if ((status.terminalInstalled || targetPathResolvesToLiveFile(status.installTargetPath)) && !repair) {
    settle({ completedAt, outcome: "already-available", command: status.command });
    return "already-available";
  }
  if (!status.installAvailable) {
    args.logger.debug("ade_cli.auto_install_skipped", {
      command: status.command,
      reason: "installer_unavailable",
    });
    return "unavailable";
  }

  const result = await args.adeCli.installForUser();
  if (!result.ok) {
    args.logger.warn("ade_cli.auto_install_failed", {
      command: result.status.command,
      installTargetPath: result.status.installTargetPath,
      message: result.message,
    });
    return "failed";
  }
  // A fresh install writes `daex` beside `ade`. The next launch's `daex` step
  // marks it done, or leaves the re-run to the next app version.
  settle({ completedAt, outcome: "installed", command: result.status.command, daexAliasAttemptVersion: args.appVersion });
  args.logger.info("ade_cli.auto_install", {
    ok: true,
    command: result.status.command,
    installTargetPath: result.status.installTargetPath,
    message: result.message,
  });
  return "installed";
}

function pathEntryExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the command at `filePath` is one this app's installer wrote (the
 * same test `ade-cli-install-path.sh|.cmd` makes before replacing a `daex`): a
 * link into an `ade-cli/bin` folder, an AppImage shim, or a Windows shim that
 * runs `ade-cli\bin\ade.cmd`. Homebrew's and install.sh's are neither.
 */
function isDaexOwnCommand(filePath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) {
    try {
      return fs.readlinkSync(filePath).replace(/\\/g, "/").includes("/ade-cli/bin/");
    } catch {
      return false;
    }
  }
  if (!stat.isFile() || stat.size > 64 * 1024) return false;
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return text.includes("ADE_APPIMAGE_CLI") || /ade-cli[\\/]bin[\\/]ade/i.test(text);
  } catch {
    return false;
  }
}

/**
 * Add `daex` beside an `ade` this app installed before `daex` existed. Decided
 * from the files in the install folder, not from PATH. Marked done once the
 * `daex` file is there, or when there is nothing of ours to add it beside. It
 * never writes over an `ade` or a `daex` another install owns. The installer
 * runs at most once per app version (`daexAliasAttemptVersion`), so one that
 * fails or writes no `daex` waits for an update.
 */
async function ensureDaexAlias(
  args: AdeCliAutoInstallArgs,
  marker: AdeCliAutoInstall,
  readStatus?: () => Promise<Awaited<ReturnType<AdeCliAutoInstallArgs["adeCli"]["getStatus"]>>>,
): Promise<"done" | "disabled"> {
  if (marker.daexAliasCheckedV2At) return "done";
  const checkedAt = (args.now ?? (() => new Date()))().toISOString();
  const updateMarker = (fields: Partial<AdeCliAutoInstall>): void => {
    const current = args.readState();
    if (!current.adeCliAutoInstall) return;
    args.writeState({ ...current, adeCliAutoInstall: { ...current.adeCliAutoInstall, ...fields } });
  };
  const markChecked = (): void => updateMarker({ daexAliasCheckedV2At: checkedAt });
  const status = await (readStatus ? readStatus() : args.adeCli.getStatus());
  if (isIsolatedOrScratchLaunch(args.env ?? process.env, status.bundledBinDir, args.platform ?? process.platform)) {
    args.logger.debug("ade_cli.auto_install_skipped", {
      command: status.command,
      reason: "isolated_or_scratch_bundle",
      bundledBinDir: status.bundledBinDir,
    });
    return "disabled";
  }
  const aliasPath = status.aliasInstallTargetPath;
  if (!status.aliasCommand || !aliasPath) {
    markChecked();
    return "done";
  }
  // A `daex` is there already (ours, or another install's that stays as it is),
  // or the `ade` there is not ours (Homebrew and install.sh add `daex` themselves).
  if (pathEntryExists(aliasPath) || !isDaexOwnCommand(status.installTargetPath)) {
    markChecked();
    return "done";
  }
  // This build cannot install: an update retries.
  if (!status.installAvailable) return "done";
  if (marker.daexAliasAttemptVersion === args.appVersion) return "done";
  // Files only: a folder the person took off PATH, leaving its `ade`, stays off.
  const result = await args.adeCli.installForUser({ keepPath: true });
  if (result.ok && pathEntryExists(aliasPath)) {
    markChecked();
    args.logger.info("ade_cli.daex_alias_installed", {
      command: status.aliasCommand,
      aliasInstallTargetPath: aliasPath,
    });
    return "done";
  }
  updateMarker({ daexAliasAttemptVersion: args.appVersion });
  args.logger.warn("ade_cli.daex_alias_failed", {
    command: status.aliasCommand,
    aliasInstallTargetPath: aliasPath,
    appVersion: args.appVersion,
    message: result.ok ? "the installer ran but did not write the daex command" : result.message,
  });
  return "done";
}

function canonicalWindowsPath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function readWindowsCmdShimTargetDir(shimPath: string): string | null {
  let shim: string;
  try {
    if (fs.statSync(shimPath).size > 64 * 1024) return null;
    shim = fs.readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const target = /"([^"\r\n]*[\\/]ade-cli[\\/]bin[\\/][^"\\/\r\n]+)"/i.exec(shim)?.[1];
  return target ? path.dirname(target) : null;
}

function windowsShimPointsToBinDir(shimPath: string, ownBinDir: string): boolean {
  const targetBinDir = readWindowsCmdShimTargetDir(shimPath);
  if (!targetBinDir) return false;
  return pathsEqual(canonicalWindowsPath(targetBinDir), canonicalWindowsPath(ownBinDir), "win32");
}

function windowsTerminalLauncherUpToDate(
  shimPath: string,
  expectedEntryPath: string,
  launcherSource: string,
  expectedDefaultAdeHome: string | null,
): boolean {
  const exePath = windowsExePathForShim(shimPath);
  const launchPath = windowsLaunchPathForShim(shimPath);
  if (!pathEntryExists(exePath)) return false;
  if (!isWindowsCliLauncherBinaryCurrent(launcherSource, exePath)) return false;
  const parsed = readAdeLaunchFile(launchPath);
  const entry = parsed?.args[0]?.trim();
  if (!entry) return false;
  if (!pathsEqual(canonicalWindowsPath(entry), canonicalWindowsPath(expectedEntryPath), "win32")) return false;
  if (expectedDefaultAdeHome === null) {
    return parsed?.defaultAdeHome == null;
  }
  if (!parsed?.defaultAdeHome) return false;
  return pathsEqual(canonicalWindowsPath(parsed.defaultAdeHome), canonicalWindowsPath(expectedDefaultAdeHome), "win32");
}

/**
 * Windows only: ensure an existing `.cmd` Terminal install belonging to THIS
 * installation also has its native `.exe` + `.launch` files up to date (for
 * installs that upgraded from `.cmd`-only without running the NSIS installer,
 * after an earlier launcher fallback, or after a Beta/Alpha channel-home
 * migration). Leaves shims owned by other installations (including other
 * same-channel copies) untouched, never modifies User PATH (`keepPath: true`),
 * and caps failed retries to once per app version.
 */
async function ensureWindowsTerminalLauncher(
  args: AdeCliAutoInstallArgs,
  readStatus: () => Promise<Awaited<ReturnType<AdeCliAutoInstallArgs["adeCli"]["getStatus"]>>>,
): Promise<void> {
  const env = args.env ?? process.env;
  const status = await readStatus();
  if (!status.installAvailable || !status.bundledBinDir) return;
  if (!windowsShimPointsToBinDir(status.installTargetPath, status.bundledBinDir)) return;
  const resourcesPath = path.resolve(status.bundledBinDir, "..", "..");
  const launcherSource = resolveWindowsCliLauncherSource({ resourcesPath, includeStandaloneFallback: false });
  if (!launcherSource) return;
  const expectedEntryPath = path.join(resourcesPath, "ade-cli", "cli.cjs");
  const rawChannel = env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase() || readPackagedChannel(status.bundledBinDir);
  const channel = rawChannel === "beta" || rawChannel === "alpha" ? rawChannel : null;
  const userHome = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
  const expectedDefaultAdeHome = channel ? resolveWindowsChannelAdeHome(channel, userHome) : null;

  const shimsToCheck = [status.installTargetPath];
  if (status.aliasInstallTargetPath && windowsShimPointsToBinDir(status.aliasInstallTargetPath, status.bundledBinDir)) {
    shimsToCheck.push(status.aliasInstallTargetPath);
  }
  if (
    shimsToCheck.every((shimPath) =>
      windowsTerminalLauncherUpToDate(shimPath, expectedEntryPath, launcherSource, expectedDefaultAdeHome))
  ) {
    return;
  }

  const currentMarker = args.readState().adeCliAutoInstall;
  if (!currentMarker || currentMarker.windowsLauncherAttemptVersion === args.appVersion) {
    return;
  }

  const updateMarker = (fields: Partial<AdeCliAutoInstall>): void => {
    const current = args.readState();
    if (!current.adeCliAutoInstall) return;
    args.writeState({ ...current, adeCliAutoInstall: { ...current.adeCliAutoInstall, ...fields } });
  };

  const result = await args.adeCli.installForUser({ keepPath: true });
  const ready = result.ok && shimsToCheck.every((shimPath) =>
    windowsTerminalLauncherUpToDate(shimPath, expectedEntryPath, launcherSource, expectedDefaultAdeHome));
  if (ready) {
    args.logger.info("ade_cli.windows_launcher_installed", {
      command: status.command,
      aliasCommand: status.aliasCommand ?? null,
      targetDir: path.dirname(status.installTargetPath),
    });
    return;
  }
  updateMarker({ windowsLauncherAttemptVersion: args.appVersion });
  args.logger.warn("ade_cli.windows_launcher_upgrade_failed", {
    command: status.command,
    targetDir: path.dirname(status.installTargetPath),
    appVersion: args.appVersion,
    message: result.ok ? "the installer ran but did not materialize the native Windows launcher" : result.message,
  });
}

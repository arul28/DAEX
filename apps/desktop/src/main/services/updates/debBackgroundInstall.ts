import { spawn } from "node:child_process";
import path from "node:path";

/**
 * A pkexec/sudo-wrapped install command that exited non-zero. Carries the exit
 * code and stderr so the caller can tell a refused password prompt from a dpkg
 * failure, and so the reason ("Request dismissed", "pkexec must be setuid
 * root") reaches the log instead of a bare exit code.
 */
class DebInstallCommandError extends Error {
  constructor(
    readonly command: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    const detail = stderr.trim().slice(-2_000);
    super(`Command ${command} exited with code ${exitCode}${detail ? `: ${detail}` : ""}`);
    this.name = "DebInstallCommandError";
  }
}

// dpkg itself exits 0-2. 126 is pkexec's "dismissed or not authorized", and
// 126/127 are also the shell's "cannot run" / "not found": dpkg never ran.
function failedBeforeDpkgRan(error: unknown): boolean {
  return error instanceof DebInstallCommandError && (error.exitCode === 126 || error.exitCode === 127);
}

// `apt-get install -f -y` only repairs missing dependencies after `dpkg -i`
// actually unpacked the package. Running it after a corrupt archive, missing
// file, or lock error exits 0 on a clean system and would falsely mark the
// failed update as installed.
function isDpkgDependencyError(error: unknown): boolean {
  if (!(error instanceof DebInstallCommandError)) return false;
  if (failedBeforeDpkgRan(error) || error.exitCode === 2) return false;
  const output = error.stderr;
  if (/not a debian format archive|cannot access archive|unable to lock|is locked by another process/i.test(output)) {
    return false;
  }
  // Match canonical English dependency errors (with LC_ALL=C) as well as
  // untranslated Debian control field / flag tokens emitted even on localized
  // desktops where pkexec strips locale env vars.
  return /dependency problems|pre-dependency problem|unmet dependencies|\b(?:Pre-)?Depends:|--configure/i.test(output);
}

function validateDebInstallerPath(installerPath: string): string {
  const trimmed = installerPath.trim();
  if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
    throw new Error("Invalid .deb update installer path");
  }
  if (!trimmed.endsWith(".deb")) {
    throw new Error("Update installer path must end with .deb");
  }
  return path.resolve(trimmed);
}

function resolveElevatedCommand(
  updater: DebUpdaterInternals,
  commandWithArgs: string[],
): { cmd: string; args: string[]; env?: NodeJS.ProcessEnv } {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (isRoot) {
    return { cmd: commandWithArgs[0]!, args: commandWithArgs.slice(1) };
  }
  if (updater.hasCommand("pkexec")) {
    // Pass argv directly to pkexec with `shell: false` — never interpolate into
    // `/bin/bash -c '...'` where quotes or shell metacharacters execute as root.
    return { cmd: "pkexec", args: commandWithArgs };
  }
  if (updater.hasCommand("sudo")) {
    return { cmd: "sudo", args: ["--", ...commandWithArgs] };
  }
  throw new Error("No privilege elevation command (pkexec or sudo) found to install .deb update.");
}

/**
 * Installs a downloaded Linux .deb without blocking the main thread.
 *
 * electron-updater's `DebUpdater` runs pkexec/sudo and dpkg through
 * `spawnSync`, which freezes the main thread for the whole polkit prompt and
 * dpkg run (GNOME then offers Force Quit, which can leave the package half
 * installed).
 */

// The parts of electron-updater 6.8's `DebUpdater` (and the `LinuxUpdater` and
// `BaseUpdater` it extends) that the background install reuses.
export type DebUpdaterInternals = {
  quitAndInstallCalled?: boolean;
  installDebInBackground?: () => Promise<void>;
  readonly installerPath: string | null;
  readonly downloadedUpdateHelper: { readonly file?: string | null; readonly downloadedFileInfo: unknown } | null;
  readonly _logger: { info: (message: string) => void; warn: (message: string) => void; error: (message: string) => void };
  hasCommand: (cmd: string) => boolean;
  detectPackageManager: (pms: string[]) => string;
  runCommandWithSudoIfNeeded: (commandWithArgs: string[]) => string;
  spawnSyncLog: (cmd: string, args?: string[], env?: NodeJS.ProcessEnv) => string;
  doInstall: (options: { isForceRunAfter: boolean }) => boolean;
  app: { relaunch: () => void };
};

export type DebUpdaterClass = {
  installWithCommandRunner: (
    packageManager: string,
    installerPath: string,
    commandRunner: (commandWithArgs: string[]) => void,
    logger: DebUpdaterInternals["_logger"],
  ) => void;
  prototype: { spawnSyncLog: DebUpdaterInternals["spawnSyncLog"] };
};

/**
 * {@link attachBackgroundDebInstall} for an updater a caller passed in, when
 * it is a `DebUpdater`. The check reads the updater's own fields, so it never
 * loads electron-updater.
 */
export function attachBackgroundDebInstallIfDebUpdater(updater: object): void {
  const candidate = updater as Partial<DebUpdaterInternals> & { constructor?: Partial<DebUpdaterClass> };
  if (
    typeof candidate.runCommandWithSudoIfNeeded === "function"
    && typeof candidate.hasCommand === "function"
    && typeof candidate.detectPackageManager === "function"
    && typeof candidate.constructor?.installWithCommandRunner === "function"
  ) {
    attachBackgroundDebInstall(candidate as DebUpdaterInternals, candidate.constructor as DebUpdaterClass);
  }
}

/**
 * Asks electron-updater for the exact command it would run (package manager,
 * pkexec/sudo choice, quoting, environment) and runs it with an async `spawn`
 * instead, keeping its `apt-get install -f -y` fallback when
 * dpkg fails. A dismissed or refused pkexec prompt (exit 126) is not a dpkg
 * failure: it stops the install, so the person is not asked twice and the app
 * is not relaunched on the old version. After a successful install, `doInstall` only relaunches, so the
 * normal `quitAndInstall` quits as usual (`before-quit-for-update` included).
 */
export function attachBackgroundDebInstall(updater: DebUpdaterInternals, DebUpdater: DebUpdaterClass): void {
  if (updater.installDebInBackground) return;
  let installed = false;
  const nativeDoInstall = updater.doInstall;
  updater.doInstall = function (options) {
    if (!installed) return nativeDoInstall.call(this, options);
    installed = false;
    if (options.isForceRunAfter) this.app.relaunch();
    return true;
  };

  const runWithSudo = (commandWithArgs: string[]): Promise<void> => {
    const { cmd, args, env } = resolveElevatedCommand(updater, commandWithArgs);
    updater._logger.info(`Executing: ${cmd} with args: ${args}`);
    return new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, args, {
        env: { ...process.env, LC_ALL: "C", LANG: "C", ...env },
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.once("error", reject);
      child.once("close", (status) => {
        if (status === 0) {
          resolve();
          return;
        }
        const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
        updater._logger.error(combined);
        reject(new DebInstallCommandError(cmd, status, combined));
      });
    });
  };

  updater.installDebInBackground = async () => {
    // Prefer the raw downloaded file path over `LinuxUpdater.installerPath`,
    // which backslash-escapes spaces for its legacy `bash -c` invocation and
    // would pass literal `\ ` to `dpkg -i` when executed with `shell: false`.
    const rawInstallerPath = updater.downloadedUpdateHelper?.file ?? updater.installerPath;
    if (rawInstallerPath == null || updater.downloadedUpdateHelper?.downloadedFileInfo == null) {
      throw new Error("No update filepath provided, can't quit and install");
    }
    const installerPath = validateDebInstallerPath(rawInstallerPath);
    if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt")) {
      throw new Error("Neither dpkg nor apt command found. Cannot install .deb package.");
    }
    // The recording runner never throws, so only the first command is kept
    // and electron-updater's own fallback branch does not run here.
    let install: string[] | undefined;
    DebUpdater.installWithCommandRunner(
      updater.detectPackageManager(["dpkg", "apt"]),
      installerPath,
      (commandWithArgs) => {
        install ??= commandWithArgs;
      },
      updater._logger,
    );
    if (!install) throw new Error("electron-updater did not choose an install command");
    const command = install;
    installed = false;
    // Keeps electron-updater's quit handler from starting its own install
    // while this one runs.
    updater.quitAndInstallCalled = true;
    try {
      await runWithSudo(command).catch((error: unknown) => {
        if (command[0] !== "dpkg" || !isDpkgDependencyError(error)) throw error;
        updater._logger.warn(error instanceof Error ? error.message : String(error));
        updater._logger.warn("dpkg installation failed with dependency problems, trying to fix broken dependencies with apt-get");
        return runWithSudo(["apt-get", "install", "-f", "-y"]);
      });
    } finally {
      updater.quitAndInstallCalled = false;
    }
    installed = true;
  };
}

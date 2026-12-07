import { spawn } from "node:child_process";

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
  readonly downloadedUpdateHelper: { readonly downloadedFileInfo: unknown } | null;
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
 * Ported from T3 Code (pingdotgg/t3code#46949).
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
    let resolved: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv } | undefined;
    updater.spawnSyncLog = function (cmd, args = [], env) {
      // `command -v` probes (sudo choice) stay synchronous; they return at once.
      if (cmd === "command") return DebUpdater.prototype.spawnSyncLog.call(this, cmd, args, env);
      resolved = { cmd, args, env };
      return "";
    };
    try {
      updater.runCommandWithSudoIfNeeded(commandWithArgs);
    } finally {
      delete (updater as Partial<DebUpdaterInternals>).spawnSyncLog;
    }
    if (!resolved) return Promise.reject(new Error("electron-updater did not resolve an install command"));
    const { cmd, args, env } = resolved;
    updater._logger.info(`Executing: ${cmd} with args: ${args}`);
    return new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, args, {
        env: { ...process.env, ...env },
        shell: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.once("error", reject);
      child.once("close", (status) => {
        if (status === 0) {
          resolve();
          return;
        }
        updater._logger.error(stderr);
        reject(new DebInstallCommandError(cmd, status, stderr));
      });
    });
  };

  updater.installDebInBackground = async () => {
    const installerPath = updater.installerPath;
    if (installerPath == null || updater.downloadedUpdateHelper?.downloadedFileInfo == null) {
      throw new Error("No update filepath provided, can't quit and install");
    }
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
        if (command[0] !== "dpkg" || failedBeforeDpkgRan(error)) throw error;
        updater._logger.warn(error instanceof Error ? error.message : String(error));
        updater._logger.warn("dpkg installation failed, trying to fix broken dependencies with apt-get");
        return runWithSudo(["apt-get", "install", "-f", "-y"]);
      });
    } finally {
      updater.quitAndInstallCalled = false;
    }
    installed = true;
  };
}

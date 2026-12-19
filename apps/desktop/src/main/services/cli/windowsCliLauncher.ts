/**
 * The native `ade.exe` / `daex.exe` launcher on Windows.
 *
 * `ade.cmd` / `daex.cmd` runs through cmd.exe, which adds ~20–25 ms per call
 * and ends a command at its first line feed: a multi-line `--prompt` or
 * `--text` reached the CLI as its first line, and every argument after it was
 * lost (ledger #46, W2). A packaged DAEX runs its CLI as
 * `ADE.exe <resources>\ade-cli\cli.cjs` with ELECTRON_RUN_AS_NODE=1, which one
 * path cannot express, so DAEX ships a tiny launcher
 * (`resources/native/ade-cli-launcher.exe`, native/ADECliLauncherWin). It is
 * copied beside a `<name>.launch` file that says what to run, both for agent
 * environments (ADE_CLI_PATH and per-brain shims) and for Terminal installs
 * (`%LOCALAPPDATA%\ADE\bin\daex.exe` + `ade.exe`, where PATHEXT resolves `.EXE`
 * before `.CMD`); the launcher passes the rest of its command line on verbatim.
 * The `.cmd` wrappers stay beside it as the fallback.
 *
 * Everything here is a no-op off Windows, and every failure names its reason
 * so the caller keeps `.cmd` and says why: a missing or uncopyable launcher
 * costs speed and multi-line arguments, never the CLI.
 */
import fs from "node:fs";
import path from "node:path";
import { standaloneNativeHelperCandidates } from "../native/nativeHelperPaths";

export const WINDOWS_CLI_LAUNCHER_BINARY = "ade-cli-launcher.exe";
/** The env var `ade.cmd` sets so the CLI can warn about cmd.exe's line cut. */
export const ADE_CLI_VIA_CMD_ENV = "ADE_CLI_VIA_CMD";

/**
 * The Node compile cache `ade.cmd` turns on: without it every agent `ade`
 * call re-parses the ~20 MB cli.cjs. The caller's own NODE_COMPILE_CACHE or
 * NODE_DISABLE_COMPILE_CACHE wins, as in the wrapper.
 */
export function windowsCliCompileCacheDefault(adeHome: string): { guards: string[]; name: string; value: string } {
  return {
    guards: ["NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE"],
    name: "NODE_COMPILE_CACHE",
    value: path.win32.join(adeHome, "cache", "node-compile"),
  };
}

export type WindowsCliLaunchSpec = {
  /** The program to run: ADE.exe (Electron), node.exe, or a native ade.exe. */
  exe: string;
  /** Leading arguments, e.g. the cli.cjs entry. */
  args?: readonly string[];
  /** Always set. */
  env?: ReadonlyArray<readonly [string, string]>;
  /** Set only when the caller's env names no brain (no ADE_HOME, no ADE_RUNTIME_SOCKET_PATH). */
  brainDefaults?: ReadonlyArray<readonly [string, string]>;
  /** `value;<existing>`. */
  prepend?: ReadonlyArray<readonly [string, string]>;
  /** Removed before the child starts. */
  unset?: readonly string[];
  /** Set only when none of `guards` is set (the Node compile cache, as `ade.cmd` sets it). */
  ifNone?: ReadonlyArray<{ guards: readonly string[]; name: string; value: string }>;
  /**
   * Run the Node that ADE_CLI_NODE names instead of the bundled runtime.
   * The same rule as ade-cli-windows-wrapper.cmd.
   */
  ttyNode?: boolean;
};

/**
 * The launch spec for a CLI the Electron app runs as Node: `ADE.exe <cli.cjs>`
 * with ELECTRON_RUN_AS_NODE, the app's module dirs on NODE_PATH, and the
 * brain defaults, as `ade.cmd` runs it. Also what `ade.cmd` did besides: a
 * warm compile cache for every call, and the Node ADE_CLI_NODE names when set.
 */
export function electronCliLaunchSpec(input: {
  /** The app's `ADE.exe`. */
  execPath: string;
  /** The CLI entry, `<resources>\ade-cli\cli.cjs`. */
  entryPath: string;
  /** Put in front of the caller's NODE_PATH. */
  nodeModulePaths: readonly string[];
  /** Set only when the caller's env names no brain. */
  brainDefaults: ReadonlyArray<readonly [string, string]>;
  /** The ADE home whose compile cache the CLI warms. */
  adeHome: string;
  /** Extra guarded env defaults (channel identity, packaged agent-skills dir). */
  extraIfNone?: ReadonlyArray<{ guards: readonly string[]; name: string; value: string }>;
}): WindowsCliLaunchSpec {
  return {
    exe: input.execPath,
    args: [input.entryPath],
    env: [["ELECTRON_RUN_AS_NODE", "1"]],
    brainDefaults: input.brainDefaults,
    prepend: input.nodeModulePaths.length ? [["NODE_PATH", input.nodeModulePaths.join(";")]] : [],
    unset: [ADE_CLI_VIA_CMD_ENV],
    ifNone: [windowsCliCompileCacheDefault(input.adeHome), ...(input.extraIfNone ?? [])],
    ttyNode: true,
  };
}

/** A value one `ade.launch` line can carry: no line break or NUL. */
function launchSafe(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

/**
 * The `ade.launch` text for `spec` (format in native/ADECliLauncherWin/src/main.cpp).
 * Null when a path or value cannot be written on one line.
 */
export function renderWindowsCliLaunchFile(spec: WindowsCliLaunchSpec): string | null {
  const lines = ["ade-launch 1"];
  const values: string[] = [spec.exe, ...(spec.args ?? [])];
  if (!spec.exe.trim() || values.some((value) => !launchSafe(value))) return null;
  lines.push(`exe ${spec.exe}`);
  for (const arg of spec.args ?? []) lines.push(`arg ${arg}`);
  const assignments: Array<[string, ReadonlyArray<readonly [string, string]> | undefined]> = [
    ["env", spec.env],
    ["default", spec.brainDefaults],
    ["prepend", spec.prepend],
  ];
  for (const [directive, entries] of assignments) {
    for (const [name, value] of entries ?? []) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !launchSafe(value)) continue;
      lines.push(`${directive} ${name}=${value}`);
    }
  }
  for (const name of spec.unset ?? []) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) lines.push(`unset ${name}`);
  }
  const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
  for (const entry of spec.ifNone ?? []) {
    if (!envName.test(entry.name) || !launchSafe(entry.value) || entry.guards.some((guard) => !envName.test(guard))) continue;
    lines.push(`ifnone ${entry.guards.join(",")} ${entry.name}=${entry.value}`);
  }
  if (spec.ttyNode) lines.push("ttynode 1");
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Where the shipped launcher is, for a CLI entry or an Electron resources
 * directory: `<resources>/native/ade-cli-launcher.exe`, packaged or in a dev
 * checkout (`apps/desktop/resources/native`). Null when none exists.
 */
export function resolveWindowsCliLauncherSource(input: {
  resourcesPath?: string | null;
  cliEntry?: string | null;
  exists?: (candidate: string) => boolean;
  /**
   * When false (packaged desktop app), look only inside this build's own
   * resources/entry paths and never borrow another install's launcher binary.
   */
  includeStandaloneFallback?: boolean;
}): string | null {
  const exists = input.exists ?? ((candidate: string) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  const isPosixPath = (value: string | null | undefined): boolean =>
    Boolean(value && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\"));
  const pathApi = isPosixPath(input.resourcesPath?.trim()) || isPosixPath(input.cliEntry?.trim())
    ? path.posix
    : path.win32;
  const candidates: string[] = [];
  if (input.resourcesPath?.trim()) candidates.push(pathApi.join(input.resourcesPath.trim(), "native", WINDOWS_CLI_LAUNCHER_BINARY));
  if (input.cliEntry?.trim()) {
    const entryDir = pathApi.dirname(input.cliEntry.trim());
    // Packaged: <resources>/ade-cli/cli.cjs. Dev: <repo>/apps/ade-cli/dist/cli.cjs or src/cli.ts.
    candidates.push(pathApi.join(entryDir, "..", "native", WINDOWS_CLI_LAUNCHER_BINARY));
    candidates.push(pathApi.join(entryDir, "..", "..", "desktop", "resources", "native", WINDOWS_CLI_LAUNCHER_BINARY));
  }
  // A CLI-only install (`install.ps1`): the runtime archive's own native
  // folder, then an installed DAEX app's. A brain on that runtime is one Node
  // SEA executable, which cannot be a launcher's `exe` for a script, so it
  // keeps the gh shim off (configureGithubShellShim); a launcher whose
  // command is a real Node or Electron finds its exe here.
  if (input.includeStandaloneFallback !== false) {
    candidates.push(...standaloneNativeHelperCandidates({ binaryName: WINDOWS_CLI_LAUNCHER_BINARY, prefer: "runtime", platform: "win32" }));
  }
  return candidates.map((candidate) => pathApi.normalize(candidate)).find(exists) ?? null;
}

function sameFileContents(a: string, b: string): boolean {
  try {
    const left = fs.statSync(a);
    const right = fs.statSync(b);
    if (left.size !== right.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** True when an installed launcher `.exe` already has the exact bytes of `launcherSource`. */
export function isWindowsCliLauncherBinaryCurrent(launcherSource: string, exePath: string): boolean {
  return sameFileContents(launcherSource, exePath);
}

const MAX_LAUNCH_FILE_BYTES = 64 * 1024;
const LAUNCHER_LEFTOVER_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\.(?:exe|launch)\.old\.[A-Za-z0-9._-]+$/i;

export type ParsedAdeLaunchFile = {
  exe: string | null;
  args: string[];
  defaultAdeHome: string | null;
};

/**
 * Parse a `<name>.launch` sidecar written by DAEX (`ade-launch 1`). Returns
 * null when the file does not exist, cannot be read, or does not carry the
 * `ade-launch 1` header.
 */
export function readAdeLaunchFile(filePath: string): ParsedAdeLaunchFile | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_LAUNCH_FILE_BYTES) return null;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const lines = raw.split(/\r?\n/);
    if (lines[0] !== "ade-launch 1") return null;
    let exe: string | null = null;
    const args: string[] = [];
    let defaultAdeHome: string | null = null;
    for (const line of lines.slice(1)) {
      if (!line) continue;
      if (line.startsWith("exe ")) exe = line.slice(4);
      else if (line.startsWith("arg ")) args.push(line.slice(4));
      else if (line.startsWith("default ADE_HOME=")) defaultAdeHome = line.slice("default ADE_HOME=".length);
    }
    return { exe, args, defaultAdeHome };
  } catch {
    return null;
  }
}

/** True when `filePath` is a readable DAEX `ade-launch 1` sidecar file. */
export function isAdeLaunchFile(filePath: string): boolean {
  return readAdeLaunchFile(filePath) !== null;
}

/**
 * Remove renamed-aside launcher files (`<name>.exe.old.*`, `<name>.launch.old.*`)
 * left behind by an earlier upgrade while a command was still running. Files
 * that are still held open by a live process are skipped silently so a later
 * start, install, or uninstall can remove them once that process exits.
 */
export function cleanupWindowsCliLauncherLeftovers(
  dir: string,
  names?: readonly string[],
): { removed: string[]; remaining: string[] } {
  const removed: string[] = [];
  const remaining: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { removed, remaining };
  }
  const allowed = names ? new Set(names.map((name) => name.toLowerCase())) : null;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = LAUNCHER_LEFTOVER_PATTERN.exec(entry.name);
    if (!match) continue;
    if (allowed && !allowed.has(match[1]!.toLowerCase())) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      fs.rmSync(fullPath, { force: true });
      removed.push(fullPath);
    } catch {
      remaining.push(fullPath);
    }
  }
  return { removed, remaining };
}

export type WindowsCliLauncherInstallReasonCode =
  | "launcher_missing"
  | "invalid_spec"
  | "foreign_file"
  | "copy_failed"
  | "write_failed";

export type WindowsCliLauncherInstall =
  | { exePath: string; reason: null; reasonCode?: undefined; swappedLocked?: boolean }
  | { exePath: null; reason: string; reasonCode: WindowsCliLauncherInstallReasonCode };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isLockedFileError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  return code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "EEXIST";
}

let launcherTempSeq = 0;

function nextTempPath(targetPath: string): string {
  launcherTempSeq += 1;
  return `${targetPath}.${process.pid}.${launcherTempSeq}.tmp`;
}

function nextAsidePath(targetPath: string): string {
  launcherTempSeq += 1;
  return `${targetPath}.old.${process.pid}.${Date.now()}.${launcherTempSeq}`;
}

/**
 * Promote `tempPath` onto `destPath`. On Windows a running `.exe` cannot be
 * overwritten in place, but it can be renamed aside in the same directory so
 * the new copy takes its name immediately; if the second rename fails, the
 * original file is renamed back so PATH never points at nothing.
 */
function promoteWithRenameAside(tempPath: string, destPath: string, destExistedBefore: boolean): { swappedLocked: boolean } {
  try {
    fs.renameSync(tempPath, destPath);
    return { swappedLocked: false };
  } catch (renameError) {
    if (!destExistedBefore || !isLockedFileError(renameError) || !fs.existsSync(destPath)) {
      throw renameError;
    }
    const asidePath = nextAsidePath(destPath);
    fs.renameSync(destPath, asidePath);
    try {
      fs.renameSync(tempPath, destPath);
    } catch (promoteError) {
      try {
        fs.renameSync(asidePath, destPath);
      } catch {
        // Best-effort restore; the original promotion error is rethrown below.
      }
      throw promoteError;
    }
    try {
      fs.rmSync(asidePath, { force: true });
    } catch {
      // Expected while the running process still holds the old image open;
      // swept on a later start, install, or uninstall.
    }
    return { swappedLocked: true };
  }
}

/**
 * Put the launcher in `dir` as `ade.exe` (or `<name>.exe`) with its `.launch`
 * file, and return the exe path, or why it could not (the caller keeps `.cmd`).
 *
 * The `.exe` is copied only when its bytes differ. On Windows a running `.exe`
 * cannot be overwritten in place, so an upgrade stages the new bytes beside it,
 * renames the running `.exe` aside to `<name>.exe.old.<id>`, moves the new copy
 * into place, and sweeps old leftovers on later installs and app starts. The
 * `.launch` file is written before a brand-new `.exe` appears so a caller never
 * sees an `.exe` without its sidecar.
 */
export function installWindowsCliLauncher(input: {
  /** `resolveWindowsCliLauncherSource`'s answer; null when the app ships none. */
  launcherSource: string | null;
  dir: string;
  spec: WindowsCliLaunchSpec;
  /**
   * The command name: the copy is `<name>.exe` beside `<name>.launch` (the
   * launcher reads the `.launch` named after itself). `ade` by default; the
   * GitHub shim installs `gh` and its git credential helper the same way.
   */
  name?: string;
  /**
   * When true (shared user bin dir such as `%LOCALAPPDATA%\ADE\bin`), refuse to
   * replace an existing `<name>.exe` or `<name>.launch` that does not belong to
   * DAEX's launcher.
   */
  preserveForeign?: boolean;
}): WindowsCliLauncherInstall {
  if (!input.launcherSource) {
    return {
      exePath: null,
      reason: `${WINDOWS_CLI_LAUNCHER_BINARY} is not in this build's resources\\native`,
      reasonCode: "launcher_missing",
    };
  }
  const body = renderWindowsCliLaunchFile(input.spec);
  if (!body) {
    return {
      exePath: null,
      reason: "a path in the CLI command holds a line break, which ade.launch cannot carry",
      reasonCode: "invalid_spec",
    };
  }
  const name = input.name && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.name) ? input.name : "ade";
  const exePath = path.join(input.dir, `${name}.exe`);
  const launchPath = path.join(input.dir, `${name}.launch`);
  let exeTemp: string | null = null;
  let launchTemp: string | null = null;
  try {
    fs.mkdirSync(input.dir, { recursive: true });
    cleanupWindowsCliLauncherLeftovers(input.dir, [name]);

    const exeExistedBefore = fs.existsSync(exePath);
    const launchExistedBefore = fs.existsSync(launchPath);
    const launchIsOurs = launchExistedBefore && isAdeLaunchFile(launchPath);
    const sameBytes = exeExistedBefore && sameFileContents(input.launcherSource, exePath);

    if (input.preserveForeign) {
      if (launchExistedBefore && !launchIsOurs) {
        return {
          exePath: null,
          reason: `${launchPath} is not a DAEX launch file; leaving it in place`,
          reasonCode: "foreign_file",
        };
      }
      if (exeExistedBefore && !launchIsOurs && !sameBytes) {
        return {
          exePath: null,
          reason: `${exePath} is not a DAEX launcher; leaving it in place`,
          reasonCode: "foreign_file",
        };
      }
    }

    if (!sameBytes) {
      exeTemp = nextTempPath(exePath);
      try {
        fs.copyFileSync(input.launcherSource, exeTemp);
      } catch (error) {
        try { fs.rmSync(exeTemp, { force: true }); } catch { /* ignore */ }
        exeTemp = null;
        return {
          exePath: null,
          reason: `copying the launcher to ${exePath} failed: ${errorText(error)}`,
          reasonCode: "copy_failed",
        };
      }
    }

    let currentLaunch: string | null = null;
    try {
      currentLaunch = fs.readFileSync(launchPath, "utf8");
    } catch {
      currentLaunch = null;
    }
    if (currentLaunch !== body) {
      launchTemp = nextTempPath(launchPath);
      try {
        fs.writeFileSync(launchTemp, body, "utf8");
        promoteWithRenameAside(launchTemp, launchPath, launchExistedBefore);
        launchTemp = null;
      } catch (error) {
        if (launchTemp) {
          try { fs.rmSync(launchTemp, { force: true }); } catch { /* ignore */ }
        }
        if (exeTemp) {
          try { fs.rmSync(exeTemp, { force: true }); } catch { /* ignore */ }
        }
        return {
          exePath: null,
          reason: `writing ${launchPath} failed: ${errorText(error)}`,
          reasonCode: "write_failed",
        };
      }
    }

    let swappedLocked = false;
    if (exeTemp !== null) {
      const stagedExeTemp = exeTemp;
      try {
        const promoted = promoteWithRenameAside(stagedExeTemp, exePath, exeExistedBefore);
        swappedLocked = promoted.swappedLocked;
        exeTemp = null;
      } catch (error) {
        try { fs.rmSync(stagedExeTemp, { force: true }); } catch { /* ignore */ }
        exeTemp = null;
        if (!exeExistedBefore && !launchExistedBefore) {
          try { fs.rmSync(launchPath, { force: true }); } catch { /* ignore */ }
        }
        return {
          exePath: null,
          reason: `copying the launcher to ${exePath} failed: ${errorText(error)}`,
          reasonCode: "copy_failed",
        };
      }
    }

    return { exePath, reason: null, swappedLocked };
  } catch (error) {
    if (exeTemp) {
      try { fs.rmSync(exeTemp, { force: true }); } catch { /* ignore */ }
    }
    if (launchTemp) {
      try { fs.rmSync(launchTemp, { force: true }); } catch { /* ignore */ }
    }
    return {
      exePath: null,
      reason: `writing the launcher in ${input.dir} failed: ${errorText(error)}`,
      reasonCode: "write_failed",
    };
  }
}

/** True when the CLI was started through `ade.cmd` (the marker env), consumed once. */
export function consumeCliViaCmdMarker(env: NodeJS.ProcessEnv = process.env): boolean {
  const via = env[ADE_CLI_VIA_CMD_ENV] === "1";
  // Never inherited: a brain started through ade.cmd must not hand the marker
  // to every agent it starts.
  delete env[ADE_CLI_VIA_CMD_ENV];
  return via;
}

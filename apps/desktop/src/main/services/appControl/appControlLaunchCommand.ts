import fs from "node:fs";
import path from "node:path";
import { commandArrayToLine, parseCommandLine } from "../../../shared/shell";
import type { WindowsShellKind } from "../../../shared/types";
import { ENV_NAME_PREFIX_SOURCE } from "../../../shared/envAliases";

export type AppControlDirectLaunch = {
  command: string;
  args: string[];
  commandForDisplay: string;
  env?: Record<string, string>;
};

export type AppControlPackageLaunch = AppControlDirectLaunch & {
  cwd: string;
};

type LaunchOptions = {
  platform?: NodeJS.Platform;
  shell?: WindowsShellKind;
};

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const FORWARDS_DEBUG = new RegExp(
  String.raw`\{${ENV_NAME_PREFIX_SOURCE}_APP_CONTROL_DEBUG_FLAGS\}|\b${ENV_NAME_PREFIX_SOURCE}_APP_CONTROL_(?:DEBUG_FLAGS|CDP_PORT|REMOTE_DEBUGGING_PORT)\b|--remote-debugging-port\b`,
);

export function commandForwardsAppControlDebug(command: string): boolean {
  return FORWARDS_DEBUG.test(command);
}

const ENV_PREFIX = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*`;
const SEGMENT_START = String.raw`(?:^|[;&|]\s*)`;

/** A shell word that is `tail` or a path ending in it, bare or quoted, with either separator. */
function pathWord(tail: string): string {
  return String.raw`(?:"(?:[^"]*[\\/])?${tail}"|'(?:[^']*[\\/])?${tail}'|(?:[^\s"';&|]*[\\/])?${tail})`;
}

/**
 * The words that start Electron, up to where its own arguments begin. A path
 * counts only inside `node_modules`, where the package's launchers live: a
 * project's own `tools/electron/cli.js` or `electron-builder` is not Electron.
 */
const ELECTRON_LAUNCHER = `(?:${[
  String.raw`electron(?:\.cmd|\.exe)?`,
  pathWord(String.raw`node_modules[\\/]\.bin[\\/]electron(?:\.cmd)?`),
  String.raw`npx(?:\.cmd)?(?:\s+(?:--yes|-y|--no|--no-install))*\s+electron`,
  String.raw`${pathWord(String.raw`node(?:\.exe)?`)}(?:\s+--?[A-Za-z][^\s"';&|]*)*\s+${pathWord(String.raw`node_modules[\\/]electron[\\/]cli\.js`)}`,
].join("|")})`;

const DIRECT_ELECTRON = new RegExp(String.raw`(${SEGMENT_START}${ENV_PREFIX}${ELECTRON_LAUNCHER})(?=\s|$)`, "i");
const LEADING_ELECTRON = new RegExp(String.raw`^${ELECTRON_LAUNCHER}(?=\s|$)`, "i");
/** A script whose last command is Electron behind `cross-env`: arguments added to the script reach Electron. */
const ENDS_IN_WRAPPED_ELECTRON = new RegExp(
  String.raw`${SEGMENT_START}(?:cross-env(?:-shell)?\s+|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)*${ELECTRON_LAUNCHER}(?:\s[^;&|]*)?$`,
  "i",
);

type PackageScriptCommand = {
  prefix: string;
  env: string;
  script: string;
  /** The command without the arguments for the script. */
  head: string;
  /** Arguments for the script, as typed; null when the command has none. */
  scriptArgs: string | null;
  /** What goes between the script name and its arguments. */
  separator: string;
};

const PACKAGE_SCRIPT = new RegExp(
  String.raw`^(?<head>(?<prefix>.*?)(?<env>${ENV_PREFIX})(?<manager>npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?<run>run\s+)?(?<script>[A-Za-z0-9:_./][A-Za-z0-9:_./-]*))(?<tail>(?:\s+(?:"[^"]*"|'[^']*'|[^\s;&|<>"'])+)*)\s*$`,
);
/** The scripts npm runs without `run`. */
const NPM_BARE_SCRIPTS = new Set(["start", "test", "stop", "restart"]);
/** Commands of pnpm, yarn and bun themselves; any other word runs the script with that name. */
const MANAGER_COMMANDS = new Set([
  "add", "audit", "ci", "create", "dlx", "exec", "i", "import", "info", "init", "install", "link", "list", "outdated",
  "pack", "patch", "publish", "remove", "rm", "uninstall", "unlink", "up", "update", "upgrade", "why", "x",
]);

function parsePackageScriptCommand(command: string): PackageScriptCommand | null {
  const groups = command.trim().match(PACKAGE_SCRIPT)?.groups;
  if (!groups?.script) return null;
  const { prefix = "", env = "", manager, run, script, head = "" } = groups;
  if (prefix && !/[;&|]\s*$/.test(prefix)) return null;
  if (!run && (manager === "npm" ? !NPM_BARE_SCRIPTS.has(script) : MANAGER_COMMANDS.has(script))) return null;
  const tail = (groups.tail ?? "").trim();
  if (!tail) return { prefix, env, script, head, scriptArgs: null, separator: " " };
  // npm keeps what comes before `--` for itself. yarn takes a `--` out too; pnpm and bun hand it to the script.
  const separated = tail.match(/^--(?:\s+|$)/);
  if (manager === "npm" && !separated) return null;
  const dropsSeparator = separated != null && (manager === "npm" || manager === "yarn");
  return {
    prefix,
    env,
    script,
    head,
    scriptArgs: dropsSeparator ? tail.slice(separated[0].length) : tail,
    separator: manager === "npm" ? " -- " : " ",
  };
}

export function commandLooksLikePackageScriptLaunch(command: string): boolean {
  return parsePackageScriptCommand(command) != null;
}

export function commandLooksLikeDirectElectronLaunch(command: string): boolean {
  return DIRECT_ELECTRON.test(command.trim());
}

export function unquoteShellValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
    || (trimmed.startsWith("\"") && trimmed.endsWith("\""))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function insertDebugFlagsIntoDirectElectronCommand(command: string, debugFlags: string[]): string {
  const flags = debugFlags.map(shellQuote).join(" ");
  return command.replace(DIRECT_ELECTRON, (launcher) => `${launcher} ${flags}`);
}

function takeLeadingEnv(input: string): { env: Record<string, string>; rest: string } {
  const env: Record<string, string> = {};
  let rest = input.trim();
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))(?:\s+|$)/;
  while (rest) {
    const match = rest.match(assignment);
    if (!match) break;
    env[match[1]!] = match[2] ?? match[3] ?? match[4] ?? "";
    rest = rest.slice(match[0].length).trimStart();
  }
  return { env, rest };
}

type ElectronArgv = { env: Record<string, string>; launcher: string[]; appArgs: string[] };

function parseElectronArgv(command: string, platform: NodeJS.Platform): ElectronArgv | null {
  const { env, rest } = takeLeadingEnv(command);
  // Windows' CRT argv rules do not recognize PowerShell-style single quotes.
  // Accepting them here would silently split paths containing spaces; leave
  // those commands to the selected shell, which owns their quoting semantics.
  if (platform === "win32" && rest.includes("'")) return null;
  // Chains, pipes and redirects are the shell's, also with no space (`electron .; echo hi`).
  if (/[;&|<>]/.test(rest.replace(/"[^"]*"/g, ""))) return null;
  const launcher = rest.match(LEADING_ELECTRON)?.[0];
  if (!launcher) return null;
  try {
    return {
      env,
      launcher: parseCommandLine(launcher, { platform }),
      appArgs: parseCommandLine(rest.slice(launcher.length), { platform }),
    };
  } catch {
    return null;
  }
}

/**
 * npm's own `npx.cmd` finds its files from the path it was called by, and a
 * bare quoted name makes that the app's folder: a direct spawn needs its full path.
 */
function windowsNpxPath(command: string): string {
  if (!/^npx(?:\.cmd)?$/i.test(command)) return command;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = dir && path.join(dir, "npx.cmd");
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return command;
}

export function resolveDirectElectronLaunch(
  command: string,
  debugFlags: string[],
  options: LaunchOptions = {},
): AppControlDirectLaunch | null {
  const platform = options.platform ?? process.platform;
  const parsed = parseElectronArgv(command, platform);
  if (!parsed) return null;
  const [first, ...launcherArgs] = parsed.launcher;
  const executable = platform === "win32" ? windowsNpxPath(first!) : first!;
  const args = [...launcherArgs, ...debugFlags, ...parsed.appArgs];
  return {
    command: executable,
    args,
    commandForDisplay: commandArrayToLine([executable, ...args], { platform }),
    ...(Object.keys(parsed.env).length ? { env: parsed.env } : {}),
  };
}

/** The nearest `node_modules/.bin` with Electron, from the package up: a workspace installs it at its root. */
function electronBinDirectory(packageDir: string, platform: NodeJS.Platform): string {
  const file = platform === "win32" ? "electron.cmd" : "electron";
  for (let dir = packageDir; ; dir = path.dirname(dir)) {
    const bin = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(path.join(bin, file))) return bin;
    if (path.dirname(dir) === dir) return path.join(packageDir, "node_modules", ".bin");
  }
}

function packageDirectory(prefix: string, fallbackCwd: string): string | null {
  let packageDir = fallbackCwd;
  const cdPattern = /(?:^|[;&|]\s*)cd\s+((?:"[^"]+"|'[^']+'|[^\s;&|]+))\s*&&/g;
  const matches = Array.from(prefix.matchAll(cdPattern));
  if (prefix.replace(cdPattern, "").trim()) return null;
  const lastCd = matches.at(-1);
  if (lastCd?.[1]) {
    packageDir = path.resolve(fallbackCwd, unquoteShellValue(lastCd[1]));
  }
  return packageDir;
}

export function resolvePackageScriptElectronLaunch(
  command: string,
  debugFlags: string[],
  fallbackCwd: string,
  options: LaunchOptions = {},
): AppControlPackageLaunch | null {
  const parsed = parsePackageScriptCommand(command);
  if (!parsed) return null;
  const packageDir = packageDirectory(parsed.prefix, fallbackCwd);
  if (!packageDir) return null;

  try {
    const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const script = packageJson.scripts?.[parsed.script];
    if (typeof script !== "string" || commandForwardsAppControlDebug(script)) return null;
    const platform = options.platform ?? process.platform;
    const electron = parseElectronArgv([script, parsed.scriptArgs].filter(Boolean).join(" "), platform);
    if (!electron) return null;

    // `node node_modules/electron/cli.js` keeps its Node and Node's flags; every other launcher is the package's own Electron.
    const viaNode = /cli\.js$/i.test(electron.launcher.at(-1)!);
    const executable = viaNode
      ? electron.launcher[0]!
      : path.join(electronBinDirectory(packageDir, platform), platform === "win32" ? "electron.cmd" : "electron");
    const args = [...(viaNode ? electron.launcher.slice(1) : []), ...debugFlags, ...electron.appArgs];
    const env = {
      ...takeLeadingEnv(parsed.env).env,
      ...electron.env,
    };
    return {
      command: executable,
      args,
      cwd: packageDir,
      commandForDisplay: commandArrayToLine([executable, ...args], { platform }),
      ...(Object.keys(env).length ? { env } : {}),
    };
  } catch {
    return null;
  }
}

function prependEnvToShellSegments(script: string, envPrefix: string): string {
  const trimmedEnv = envPrefix.trim();
  if (!trimmedEnv) return script;
  return script
    .split(/(\s*&&\s*)/)
    .map((segment) => {
      if (/^\s*&&\s*$/.test(segment)) return segment;
      const trimmed = segment.trim();
      return trimmed ? `${trimmedEnv} ${trimmed}` : segment;
    })
    .join("");
}

function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// `%` is deliberately left alone. Doubling it is only correct inside a batch
// file; this builds a line for a live cmd prompt, where `%%` survives
// literally and turns `100%` into `100%%`. Nothing can escape `%` on a live
// command line -- the caller below relies on that, leaving the trailing
// `%PATH%` outside this function precisely so it still expands.
function quoteCmdSetValue(value: string): string {
  return value
    .replace(/"/g, "\"\"")
    .replace(/[\r\n]/g, " ");
}

/**
 * Rewrites a native Windows path into the MSYS form Git Bash expects:
 * `C:\Users\ade` becomes `/c/Users/ade`. Only a drive-letter root is rewritten;
 * a path that already has no drive (a UNC share, or a POSIX path) is passed
 * through with separators normalised, because MSYS understands those as-is and
 * inventing a drive letter for them would corrupt them.
 */
export function gitBashPath(value: string): string {
  const normalized = value.split(String.fromCharCode(92)).join("/");
  const drivePath = normalized.match(/^([a-z]):\/(.*)$/i);
  if (!drivePath) return normalized;
  return `/${drivePath[1]!.toLowerCase()}/${drivePath[2]}`;
}

/**
 * The package script's own command with the debug flags in it, or null when it
 * is not Electron's: the caller then adds `-- <flags>` to the command. A command
 * that already has script arguments never gets null. A second `--` would reach
 * Electron, which reads no switch after it, so the flags join those arguments,
 * and only when the script ends in Electron.
 */
export function rewritePackageScriptElectronLaunch(
  command: string,
  debugFlags: string[],
  fallbackCwd: string,
  options: LaunchOptions = {},
): string | null {
  const parsed = parsePackageScriptCommand(command);
  if (!parsed) return null;
  return rewriteParsedPackageScript(parsed, debugFlags, fallbackCwd, options)
    ?? (parsed.scriptArgs == null ? null : command);
}

function rewriteParsedPackageScript(
  parsed: PackageScriptCommand,
  debugFlags: string[],
  fallbackCwd: string,
  options: LaunchOptions = {},
): string | null {
  const { prefix, scriptArgs } = parsed;
  const envPrefix = parsed.env.trim();
  const packageDir = packageDirectory(prefix, fallbackCwd);
  if (!packageDir) return null;

  try {
    const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const script = packageJson.scripts?.[parsed.script];
    if (typeof script !== "string") return null;
    if (commandForwardsAppControlDebug(script)) return null;
    const flaggedScript = insertDebugFlagsIntoDirectElectronCommand(script, debugFlags);
    if (flaggedScript === script) {
      return scriptArgs != null && ENDS_IN_WRAPPED_ELECTRON.test(script.trim())
        ? `${parsed.head}${parsed.separator}${[...debugFlags.map(shellQuote), scriptArgs].join(" ").trim()}`
        : null;
    }
    const rewrittenScript = [flaggedScript, scriptArgs].filter(Boolean).join(" ");
    const platform = options.platform ?? process.platform;
    const packageBinPath = electronBinDirectory(packageDir, platform);
    if (platform === "win32") {
      const parsedEnv = takeLeadingEnv(envPrefix).env;
      const shell = options.shell ?? "powershell";
      if (shell === "cmd") {
        const assignments = [
          `cd /d "${quoteCmdSetValue(packageDir)}"`,
          `set "PATH=${quoteCmdSetValue(packageBinPath)};%PATH%"`,
          ...Object.entries(parsedEnv).map(
            ([key, value]) => `set "${key}=${quoteCmdSetValue(value)}"`,
          ),
        ];
        return `${assignments.join(" && ")} && ${rewrittenScript}`;
      }

      if (shell === "git-bash") {
        const expandedEnvPrefix = [
          `PATH=${shellQuote(gitBashPath(packageBinPath))}:$PATH`,
          ...Object.entries(parsedEnv).map(([key, value]) => `${key}=${shellQuote(value)}`),
        ].join(" ");
        return `cd -- ${shellQuote(gitBashPath(packageDir))} && ${prependEnvToShellSegments(rewrittenScript, expandedEnvPrefix)}`;
      }

      const assignments = [
        `Set-Location -LiteralPath ${quotePowerShellLiteral(packageDir)}`,
        `$env:PATH = ${quotePowerShellLiteral(`${packageBinPath};`)} + $env:PATH`,
        ...Object.entries(parsedEnv).map(
          ([key, value]) => `$env:${key} = ${quotePowerShellLiteral(value)}`,
        ),
      ];
      const powershellScript = rewrittenScript
        .split(/\s*&&\s*/)
        .join("; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ");
      return `${assignments.join("; ")}; ${powershellScript}`;
    }

    const expandedEnvPrefix = [`PATH=${shellQuote(packageBinPath)}:$PATH`, envPrefix].filter(Boolean).join(" ");
    return `${prefix}${prependEnvToShellSegments(rewrittenScript, expandedEnvPrefix)}`;
  } catch {
    return null;
  }
}

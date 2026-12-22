import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveTrustedWindowsTool } from "../../../../../ade-cli/src/lib/trustedWindowsTools";
import { execFileOffThread, offThreadSpawnEnabled } from "../shared/offThreadSpawn";
import { pathKey } from "../shared/pathCompare";
import { writeFileAtomic } from "../state/durableFile";
import { captureError } from "../../../shared/sentry/capture";

type ResolutionSource = "path" | "known-dir";
const PATH_MARKER_START = "__ADE_PATH_START__";
const PATH_MARKER_END = "__ADE_PATH_END__";
const ENV_MARKER_START = "__ADE_ENV_START__";
const ENV_MARKER_END = "__ADE_ENV_END__";
/** Separates the env values in a shell probe's answer (ASCII unit separator). */
const ENV_VALUE_SEPARATOR = "\u001f";

/**
 * Variables a GUI launch (Dock, Finder, a desktop launcher) misses when the
 * user sets them in a shell profile, read by the same shell probe as PATH.
 * The source-control CLIs keep their sign-in and defaults under these.
 */
export const SHELL_CONFIG_ENV_NAMES = ["GH_CONFIG_DIR", "GLAB_CONFIG_DIR", "AZURE_CONFIG_DIR"] as const;
export type ShellConfigEnvName = (typeof SHELL_CONFIG_ENV_NAMES)[number];
export type ShellConfigEnv = Partial<Record<ShellConfigEnvName, string>>;

/** One shell's answer: its PATH and the non-empty config variables it sets. */
type ShellProbeAnswer = { path: string; env: ShellConfigEnv };

export type ResolvedExecutable = {
  path: string;
  source: ResolutionSource;
};

function* executableCandidatesFromKnownLocations(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Generator<ResolvedExecutable> {
  const seen = new Set<string>();
  const nextCandidate = (
    candidatePath: string | null,
    source: ResolutionSource,
  ): ResolvedExecutable | null => {
    if (!candidatePath || seen.has(candidatePath)) return null;
    seen.add(candidatePath);
    return { path: candidatePath, source };
  };

  for (const dir of splitPathEntries(getPathEnvValue(env))) {
    const candidate = nextCandidate(resolveFromDirs(command, [dir], env), "path");
    if (candidate) yield candidate;
  }
  for (const dir of getKnownBinDirs(command, env)) {
    const candidate = nextCandidate(resolveFromDirs(command, [dir], env), "known-dir");
    if (candidate) yield candidate;
  }
  // Windows: directories an installer added to the persisted PATH after this
  // process started (see refreshWindowsPersistedPathDirs). Last, so every
  // resolution that worked before is unchanged; this only finds what the
  // inherited PATH and the known install dirs miss.
  for (const dir of cachedWindowsPersistedPathDirs()) {
    const candidate = nextCandidate(resolveFromDirs(command, [dir], env), "path");
    if (candidate) yield candidate;
  }
}

export function resolveExecutableCandidatesFromKnownLocations(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedExecutable[] {
  return [...executableCandidatesFromKnownLocations(command, env)];
}

function getHomeDir(env: NodeJS.ProcessEnv): string {
  const profile = env.USERPROFILE?.trim();
  if (process.platform === "win32") {
    if (profile && profile.length > 0) return profile;
    const home = env.HOME?.trim();
    if (home && home.length > 0) return home;
    return os.homedir();
  }
  const home = env.HOME?.trim();
  if (home && home.length > 0) return home;
  return os.homedir();
}

function uniqueNonEmpty(values: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    out.add(trimmed);
  }
  return [...out];
}

function pathListDelimiter(): string {
  return process.platform === "win32" ? ";" : path.delimiter;
}

export function getPathEnvKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return "PATH";
  // If multiple case-variants exist (e.g. both `PATH` and `Path` because
  // callers mutated `process.env.PATH` directly while Windows originally
  // set `Path`), prefer the canonical uppercase key so readers do not pick
  // up a stale inherited value.
  const keys = Object.keys(env).filter((key) => key.toLowerCase() === "path");
  if (keys.length === 0) return "Path";
  if (keys.includes("PATH")) return "PATH";
  return keys[0]!;
}

export function getPathEnvValue(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return env[getPathEnvKey(env, platform)];
}

export function setPathEnvValue(
  env: NodeJS.ProcessEnv,
  value: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const key = getPathEnvKey(env, platform);
  if (platform === "win32") {
    for (const existing of Object.keys(env)) {
      if (existing.toLowerCase() === "path" && existing !== key) {
        delete env[existing];
      }
    }
  }
  env[key] = value;
}

function expandHomePath(input: string, homeDir: string): string {
  if (input === "~") return homeDir;
  if (input.startsWith("~/")) return path.join(homeDir, input.slice(2));
  return input;
}

function parseNpmPrefix(line: string, homeDir: string): string | null {
  const match = line.match(/^\s*prefix\s*=\s*(.+?)\s*$/);
  if (!match) return null;
  const raw = match[1].trim().replace(/^['"]|['"]$/g, "");
  if (!raw) return null;
  return expandHomePath(raw, homeDir);
}

/**
 * How long a shell PATH or npm prefix read is reused. Both are read on every
 * agent env build -- the shell one by spawning a login shell synchronously,
 * which stalled the brain's event loop (and every chat's status with it) for
 * each turn. Neither changes between turns; an edited rc file shows up within
 * a minute.
 */
const ENVIRONMENT_PROBE_TTL_MS = 60_000;
const ENVIRONMENT_PROBE_CACHE_MAX = 32;
const npmPrefixBinDirsCache = new Map<string, { at: number; value: string[] }>();
const shellPathCache = new Map<string, { at: number; value: ShellProbeAnswer }>();

function rememberProbe<T>(cache: Map<string, { at: number; value: T }>, key: string, value: T): void {
  if (cache.size >= ENVIRONMENT_PROBE_CACHE_MAX && !cache.has(key)) cache.clear();
  cache.set(key, { at: Date.now(), value });
}

const npmPrefixBinDirsRefreshes = new Map<string, Promise<string[]>>();

function npmRcPaths(homeDir: string): [string, string] {
  return [
    path.join(homeDir, ".npmrc"),
    path.join(homeDir, ".config", "npm", "npmrc"),
  ];
}

function parseNpmPrefixDirsFromContents(contents: ReadonlyArray<string | null>, homeDir: string): string[] {
  const prefixes = new Set<string>();
  for (const raw of contents) {
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const prefix = parseNpmPrefix(line, homeDir);
      if (prefix) prefixes.add(prefix);
    }
  }
  return uniqueNonEmpty(
    [...prefixes].flatMap((prefix) =>
      process.platform === "win32"
        ? [prefix, path.join(prefix, "bin")]
        : [path.join(prefix, "bin")],
    ),
  );
}

function readNpmPrefixBinDirsAsync(env: NodeJS.ProcessEnv): Promise<string[]> {
  const homeDir = getHomeDir(env);
  const cached = npmPrefixBinDirsCache.get(homeDir);
  if (cached && Date.now() - cached.at < ENVIRONMENT_PROBE_TTL_MS) {
    return Promise.resolve(cached.value);
  }
  const existing = npmPrefixBinDirsRefreshes.get(homeDir);
  if (existing) return existing;
  const rcPaths = npmRcPaths(homeDir);
  const promise = Promise.all(
    rcPaths.map(async (rcPath): Promise<{ text: string | null; transientError: boolean }> => {
      try {
        return { text: await fsPromises.readFile(rcPath, "utf8"), transientError: false };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { text: null, transientError: false };
        }
        return { text: null, transientError: true };
      }
    }),
  )
    .then((reads) => {
      const hadTransientError = reads.some((entry) => entry.transientError);
      const prior = npmPrefixBinDirsCache.get(homeDir);
      if (hadTransientError && prior) {
        rememberProbe(npmPrefixBinDirsCache, homeDir, prior.value);
        return prior.value;
      }
      const value = parseNpmPrefixDirsFromContents(reads.map((entry) => entry.text), homeDir);
      rememberProbe(npmPrefixBinDirsCache, homeDir, value);
      return value;
    })
    .finally(() => {
      if (npmPrefixBinDirsRefreshes.get(homeDir) === promise) {
        npmPrefixBinDirsRefreshes.delete(homeDir);
      }
    });
  npmPrefixBinDirsRefreshes.set(homeDir, promise);
  return promise;
}

function readNpmPrefixBinDirs(env: NodeJS.ProcessEnv): string[] {
  const homeDir = getHomeDir(env);
  const cached = npmPrefixBinDirsCache.get(homeDir);
  if (cached) {
    if (Date.now() - cached.at >= ENVIRONMENT_PROBE_TTL_MS) {
      // Stale-while-revalidate: never block the Brain event loop re-reading `.npmrc`.
      void readNpmPrefixBinDirsAsync(env);
    }
    return cached.value;
  }
  const value = readNpmPrefixBinDirsUncached(homeDir);
  rememberProbe(npmPrefixBinDirsCache, homeDir, value);
  return value;
}

function readNpmPrefixBinDirsUncached(homeDir: string): string[] {
  const contents = npmRcPaths(homeDir).map((rcPath) => {
    try {
      return fs.readFileSync(rcPath, "utf8");
    } catch {
      return null;
    }
  });
  return parseNpmPrefixDirsFromContents(contents, homeDir);
}

function getWindowsKnownBinDirs(env: NodeJS.ProcessEnv, command: string): string[] {
  const homeDir = getHomeDir(env);
  const localAppData = env.LOCALAPPDATA?.trim();
  const appData = env.APPDATA?.trim();
  const programFiles = env.ProgramFiles?.trim();
  const programFilesX86 = env["ProgramFiles(x86)"]?.trim();
  const programData = env.ProgramData?.trim();
  const scoop = env.SCOOP?.trim();
  const bunInstall = env.BUN_INSTALL?.trim();
  const voltaHome = env.VOLTA_HOME?.trim();
  const pnpmHome = env.PNPM_HOME?.trim();
  const asdfDataDir = env.ASDF_DATA_DIR?.trim();
  const codexInstallDir = env.CODEX_INSTALL_DIR?.trim();

  return uniqueNonEmpty([
    // `npm i -g` writes `<cmd>.cmd` / `<cmd>.ps1` shims straight into %APPDATA%\npm.
    appData ? path.join(appData, "npm") : "",
    // Standalone/native installers put per-tool binaries under %LOCALAPPDATA%\Programs
    // or %ProgramFiles%, either directly in the tool directory or in its `bin`.
    // Claude Code's Windows installer instead uses %USERPROFILE%\.local\bin
    // (`claude.exe`), and WinGet publishes shims into the WinGet\Links dir — both
    // are listed below.
    ...(localAppData
      ? [
          path.join(localAppData, "Programs", command),
          path.join(localAppData, "Programs", command, "bin"),
        ]
      : []),
    ...(programFiles
      ? [
          path.join(programFiles, command),
          path.join(programFiles, command, "bin"),
        ]
      : []),
    localAppData ? path.join(localAppData, "Programs", "cursor", "resources", "app", "bin") : "",
    localAppData ? path.join(localAppData, "Programs", "Microsoft VS Code", "bin") : "",
    localAppData ? path.join(localAppData, "Microsoft", "WinGet", "Links") : "",
    programFiles ? path.join(programFiles, "cursor", "resources", "app", "bin") : "",
    programFiles ? path.join(programFiles, "Microsoft VS Code", "bin") : "",
    programFiles ? path.join(programFiles, "Git", "cmd") : "",
    programFiles ? path.join(programFiles, "nodejs") : "",
    programFilesX86 ? path.join(programFilesX86, "Microsoft VS Code", "bin") : "",
    programData ? path.join(programData, "chocolatey", "bin") : "",
    scoop ? path.join(scoop, "shims") : path.join(homeDir, "scoop", "shims"),
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".yarn", "bin"),
    path.join(homeDir, ".config", "yarn", "global", "node_modules", ".bin"),
    localAppData ? path.join(localAppData, "pnpm") : "",
    path.join(homeDir, ".pnpm-global", "bin"),
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".opencode", "bin"),
    path.join(homeDir, ".volta", "bin"),
    path.join(homeDir, ".asdf", "shims"),
    path.join(homeDir, ".asdf", "bin"),
    path.join(homeDir, ".nvm", "current", "bin"),
    path.join(homeDir, ".mise", "shims"),
    path.join(homeDir, ".mise", "bin"),
    path.join(homeDir, "bin"),
    bunInstall ? path.join(bunInstall, "bin") : "",
    voltaHome ? path.join(voltaHome, "bin") : "",
    pnpmHome || "",
    asdfDataDir ? path.join(asdfDataDir, "shims") : "",
    ...readNpmPrefixBinDirs(env),
    // Codex's standalone Windows installer (chatgpt.com/codex/install.ps1)
    // unpacks to $CODEX_HOME\packages\standalone\current and exposes the binary
    // through %CODEX_INSTALL_DIR%, defaulting to
    // %LOCALAPPDATA%\Programs\OpenAI\Codex\bin. It prepends that to the
    // *persisted* user PATH, which an already-running ADE never sees — so a PATH
    // lookup alone reports a real install as absent. macOS needs no equivalent
    // entry: the Unix default is $HOME/.local/bin, already listed above.
    command === "codex" ? (codexInstallDir || "") : "",
    command === "codex" && localAppData
      ? path.join(localAppData, "Programs", "OpenAI", "Codex", "bin")
      : "",
    command === "kimi" ? path.join(homeDir, ".kimi-code", "bin") : "",
    command === "kimi" && env.KIMI_CODE_HOME?.trim()
      ? path.join(env.KIMI_CODE_HOME.trim(), "bin")
      : "",
    // Cursor's Windows installer (cursor.com/install, PowerShell) writes
    // `agent.cmd`/`cursor-agent.cmd` (+ `.ps1`) into %LOCALAPPDATA%\cursor-agent
    // and adds that directory to the persisted user PATH only.
    (command === "agent" || command === "cursor-agent") && localAppData
      ? path.join(localAppData, "cursor-agent")
      : "",
  ]);
}

/**
 * The PATH a new Windows process would get today, from the registry.
 *
 * A process inherits PATH once, at launch. An installer that adds its bin dir
 * to the persisted user or machine PATH (Cursor's `agent`, Copilot via WinGet,
 * Codex's standalone installer) therefore stays invisible to an ADE — desktop
 * main or the long-lived brain — that was already running, and every such CLI
 * reads as "not installed" until ADE restarts. Explorer and new terminals pick
 * the change up from `HKCU\Environment` and the machine-wide `Session Manager\
 * Environment`; so does this.
 *
 * Read with `reg.exe` (two processes, in parallel, off the event loop where the
 * off-thread spawner is on) and reused for {@link WINDOWS_PERSISTED_PATH_TTL_MS}.
 * The synchronous readers never spawn: they take the cached answer and start a
 * background refresh when it is missing or stale, so a cold first call sees
 * only the inherited PATH. Detection paths that can wait call
 * {@link refreshWindowsPersistedPathDirs} first. macOS/Linux: always empty.
 */
const WINDOWS_PERSISTED_PATH_TTL_MS = 30_000;
const WINDOWS_PERSISTED_PATH_TIMEOUT_MS = 5_000;
const WINDOWS_PERSISTED_PATH_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  "HKCU\\Environment",
] as const;
let windowsPersistedPath: { at: number; dirs: string[] } | null = null;
let windowsPersistedPathRead: Promise<string[]> | null = null;

/**
 * The raw (unexpanded) `Path` value from a `reg export` file: UTF-16, values
 * wrapped with `\` continuations, `REG_SZ` as a quoted string and
 * `REG_EXPAND_SZ` as `hex(2):` UTF-16 bytes.
 */
function parseRegExportPathValue(text: string): string | null {
  const joined = text.replace(/^\uFEFF/, "").replace(/\\\r?\n\s*/g, "");
  const line = joined.split(/\r?\n/).find((entry) => /^"path"=/i.test(entry));
  if (!line) return null;
  const raw = line.slice(line.indexOf("=") + 1).trim();
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/\\(["\\])/g, "$1");
  const hex = /^hex\(2\):(.*)$/i.exec(raw);
  if (!hex) return null;
  const bytes = Buffer.from(hex[1]!.split(",").filter(Boolean).map((byte) => Number.parseInt(byte, 16)));
  return bytes.toString("utf16le").replace(/\0+$/, "");
}

/** Expand `%VAR%` references the way Explorer does, case-insensitively; unknown ones stay literal. */
function expandWindowsEnvReferences(value: string, env: NodeJS.ProcessEnv): string {
  const lookup = new Map<string, string>();
  for (const [key, entry] of Object.entries(env)) {
    if (typeof entry === "string") lookup.set(key.toLowerCase(), entry);
  }
  return value.replace(/%([^%;]+)%/g, (whole, name: string) => lookup.get(name.toLowerCase()) ?? whole);
}

/**
 * Reads `Path` under `key` through `reg export`, which writes UTF-16 to a
 * file. `reg query` writes to a pipe in the console's OEM code page and
 * mangles a folder such as `C:\\Users\\José` or one in Japanese; changing the
 * code page first would change it for the console of a terminal the brain
 * was started from, too.
 */
async function queryRegistryPathValue(key: string): Promise<string | null> {
  let regExe = "reg.exe";
  try {
    regExe = resolveTrustedWindowsTool("reg");
  } catch {
    // Non-standard install: fall back to the PATH spelling.
  }
  const file = path.join(os.tmpdir(), `ade-path-${process.pid}-${randomUUID()}.reg`);
  const args = ["export", key, file, "/y"];
  try {
    const exitCode = offThreadSpawnEnabled()
      ? (await execFileOffThread(regExe, args, { timeoutMs: WINDOWS_PERSISTED_PATH_TIMEOUT_MS })).exitCode
      : await new Promise<number | null>((resolve) => {
        try {
          execFile(regExe, args, { timeout: WINDOWS_PERSISTED_PATH_TIMEOUT_MS, windowsHide: true }, (error) => {
            resolve(error ? null : 0);
          });
        } catch {
          resolve(null);
        }
      });
    if (exitCode !== 0) return null;
    return parseRegExportPathValue((await fs.promises.readFile(file)).toString("utf16le"));
  } catch {
    return null;
  } finally {
    await fs.promises.rm(file, { force: true }).catch(() => undefined);
  }
}

/**
 * The persisted machine + user PATH directories (machine first, as Windows
 * builds a new process's PATH), refreshed when older than the TTL. Never
 * rejects; a failed read keeps the previous answer.
 */
export function refreshWindowsPersistedPathDirs(options: { force?: boolean } = {}): Promise<string[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  if (
    !options.force
    && windowsPersistedPath
    && Date.now() - windowsPersistedPath.at < WINDOWS_PERSISTED_PATH_TTL_MS
  ) {
    return Promise.resolve(windowsPersistedPath.dirs);
  }
  if (windowsPersistedPathRead) return windowsPersistedPathRead;
  const read = (async () => {
    try {
      const values = await Promise.all(WINDOWS_PERSISTED_PATH_KEYS.map((key) => queryRegistryPathValue(key)));
      if (values.every((value) => value === null)) {
        // Keep the last answer; retry after another TTL rather than on every call.
        if (windowsPersistedPath) windowsPersistedPath.at = Date.now();
        else windowsPersistedPath = { at: Date.now(), dirs: [] };
        return windowsPersistedPath.dirs;
      }
      const dirs = uniqueNonEmpty(
        values.flatMap((value) => splitPathEntries(value ? expandWindowsEnvReferences(value, process.env) : undefined)),
      );
      windowsPersistedPath = { at: Date.now(), dirs };
      return dirs;
    } catch {
      if (!windowsPersistedPath) windowsPersistedPath = { at: Date.now(), dirs: [] };
      return windowsPersistedPath.dirs;
    } finally {
      windowsPersistedPathRead = null;
    }
  })();
  windowsPersistedPathRead = read;
  return read;
}

/** Cached persisted PATH dirs; starts a background refresh when missing or stale. Never spawns synchronously. */
function cachedWindowsPersistedPathDirs(): string[] {
  if (process.platform !== "win32") return [];
  const current = windowsPersistedPath;
  if (!current || Date.now() - current.at >= WINDOWS_PERSISTED_PATH_TTL_MS) {
    void refreshWindowsPersistedPathDirs();
  }
  return current?.dirs ?? [];
}

function getUnixLikeKnownBinDirs(env: NodeJS.ProcessEnv, command: string): string[] {
  const homeDir = getHomeDir(env);
  const bunInstall = env.BUN_INSTALL?.trim();
  const voltaHome = env.VOLTA_HOME?.trim();
  const pnpmHome = env.PNPM_HOME?.trim();
  const asdfDataDir = env.ASDF_DATA_DIR?.trim();

  return uniqueNonEmpty([
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".yarn", "bin"),
    path.join(homeDir, ".config", "yarn", "global", "node_modules", ".bin"),
    path.join(homeDir, "Library", "pnpm"),
    path.join(homeDir, ".pnpm-global", "bin"),
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".opencode", "bin"),
    path.join(homeDir, ".volta", "bin"),
    path.join(homeDir, ".asdf", "shims"),
    path.join(homeDir, ".asdf", "bin"),
    path.join(homeDir, ".nvm", "current", "bin"),
    path.join(homeDir, ".mise", "shims"),
    path.join(homeDir, ".mise", "bin"),
    path.join(homeDir, "bin"),
    bunInstall ? path.join(bunInstall, "bin") : "",
    voltaHome ? path.join(voltaHome, "bin") : "",
    pnpmHome || "",
    asdfDataDir ? path.join(asdfDataDir, "shims") : "",
    ...readNpmPrefixBinDirs(env),
    command === "codex" ? "/Applications/Codex.app/Contents/Resources" : "",
    command === "kimi" ? path.join(homeDir, ".kimi-code", "bin") : "",
    command === "kimi" && env.KIMI_CODE_HOME?.trim()
      ? path.join(env.KIMI_CODE_HOME.trim(), "bin")
      : "",
  ]);
}

function getKnownBinDirs(
  command: string,
  env: NodeJS.ProcessEnv,
): string[] {
  return process.platform === "win32"
    ? getWindowsKnownBinDirs(env, command)
    : getUnixLikeKnownBinDirs(env, command);
}

export function isExecutableFile(candidatePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const stat = fs.statSync(candidatePath);
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

async function isExecutableFileAsync(
  candidatePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(candidatePath);
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

/** Windows launcher extensions, in the order Windows itself would try them. */
export function windowsExecutableExtensions(env: NodeJS.ProcessEnv = process.env): string[] {
  // PATHEXT is conventionally uppercase while the files on disk are lowercase
  // (`claude.exe`, `codex.cmd`). Normalize so resolved paths match the real
  // filename; NTFS lookups are case-insensitive either way.
  const pathext = uniqueNonEmpty((env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";"))
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`).toLowerCase());
  // PATHEXT never lists .PS1 (PowerShell resolves scripts itself), but a
  // PowerShell-only shim is still a real, launchable install. Try it last so a
  // .exe/.cmd sibling always wins — those run under cmd.exe, .ps1 does not.
  if (!pathext.some((ext) => ext.toLowerCase() === ".ps1")) pathext.push(".ps1");
  return pathext;
}

/**
 * Windows directory listings, reused and refreshed off the event loop.
 *
 * Matching against a listing also reports the name as it is spelled on disk:
 * NTFS lookups ignore case, so `codex.cmd` resolves against `codex.CMD`, and the
 * resolved path is surfaced in Settings and handed to other tools.
 *
 * Probing `<dir>\<command><ext>` for every PATHEXT extension in both casings
 * is 26 `stat` calls per directory, and a miss walks every PATH entry plus the
 * known install dirs. Measured on a Windows PC with an 80-entry PATH: resolving
 * the 14 CLIs ADE looks for took 29,536 `stat` calls and ~450 ms, on the
 * brain's event loop, on every provider detection pass. One `readdir` per
 * directory answers every candidate name for every command, in the casing on
 * disk. After the TTL, stale entries are returned immediately while a single
 * deduplicated `fs.promises.readdir` refreshes in the background, or cleared at
 * once via {@link invalidateExecutableLookupCache}.
 */
const WINDOWS_DIR_LISTING_TTL_MS = 30_000;
const WINDOWS_DIR_LISTING_MAX = 512;
const EXECUTABLE_LOOKUP_TTL_MS = 10_000;
const EXECUTABLE_LOOKUP_CACHE_MAX = 256;

type WindowsDirEntry = { actual: string; isFile: boolean | null };
type WindowsDirListing = Map<string, WindowsDirEntry>;

const windowsDirListings = new Map<string, { expiresAt: number; names: WindowsDirListing }>();
const windowsDirInFlight = new Map<string, Promise<WindowsDirListing>>();
const executableLookupCache = new Map<string, { expiresAt: number; value: ResolvedExecutable[] }>();
const executableLookupInFlight = new Map<string, Promise<ResolvedExecutable[]>>();
let lookupCacheGeneration = 0;

function windowsDirCacheKey(dir: string): string {
  return pathKey(path.resolve(dir));
}

function rememberWindowsDirListing(key: string, names: WindowsDirListing, generation: number): void {
  if (generation !== lookupCacheGeneration) return;
  if (windowsDirListings.size >= WINDOWS_DIR_LISTING_MAX && !windowsDirListings.has(key)) {
    const oldest = windowsDirListings.keys().next().value;
    if (oldest !== undefined) windowsDirListings.delete(oldest);
  }
  windowsDirListings.set(key, { expiresAt: Date.now() + WINDOWS_DIR_LISTING_TTL_MS, names });
}

function buildWindowsDirListing(entries: ReadonlyArray<string | fs.Dirent>): WindowsDirListing {
  const names: WindowsDirListing = new Map();
  for (const entry of entries) {
    const actual = typeof entry === "string" ? entry : entry.name;
    const isFile = typeof entry === "string"
      ? null
      : entry.isFile()
        ? true
        : entry.isDirectory()
          ? false
          : null;
    const key = actual.toLowerCase();
    if (!names.has(key)) names.set(key, { actual, isFile });
  }
  return names;
}

function refreshWindowsDirEntriesAsync(dir: string, key: string): Promise<WindowsDirListing> {
  const existing = windowsDirInFlight.get(key);
  if (existing) return existing;
  const generation = lookupCacheGeneration;
  const promise = fsPromises
    .readdir(dir, { withFileTypes: true })
    .then(
      (entries) => {
        const names = buildWindowsDirListing(entries);
        rememberWindowsDirListing(key, names, generation);
        return names;
      },
      (error: NodeJS.ErrnoException) => {
        const prior = windowsDirListings.get(key);
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR" && prior) {
          // Transient read error: keep the last known listing rather than wiping
          // installed executables for the full TTL.
          rememberWindowsDirListing(key, prior.names, generation);
          return prior.names;
        }
        const empty: WindowsDirListing = new Map();
        rememberWindowsDirListing(key, empty, generation);
        return empty;
      },
    )
    .finally(() => {
      if (windowsDirInFlight.get(key) === promise) {
        windowsDirInFlight.delete(key);
      }
    });
  windowsDirInFlight.set(key, promise);
  return promise;
}

function peekWindowsDirEntries(dir: string, key: string): WindowsDirListing | null {
  const cached = windowsDirListings.get(key);
  if (!cached) return null;
  windowsDirListings.delete(key);
  windowsDirListings.set(key, cached);
  if (cached.expiresAt <= Date.now()) {
    // Stale-while-revalidate: avoid periodic sync `readdirSync` stalls on the Brain event loop.
    void refreshWindowsDirEntriesAsync(dir, key);
  }
  return cached.names;
}

function windowsDirEntries(dir: string): WindowsDirListing {
  const key = windowsDirCacheKey(dir);
  const cached = peekWindowsDirEntries(dir, key);
  if (cached) return cached;
  const generation = lookupCacheGeneration;
  let names: WindowsDirListing;
  try {
    names = buildWindowsDirListing(fs.readdirSync(dir));
  } catch {
    // Missing or unreadable: nothing resolves here.
    names = new Map();
  }
  rememberWindowsDirListing(key, names, generation);
  return names;
}

async function windowsDirEntriesAsync(dir: string): Promise<WindowsDirListing> {
  const key = windowsDirCacheKey(dir);
  const cached = peekWindowsDirEntries(dir, key);
  if (cached) return cached;
  return await refreshWindowsDirEntriesAsync(dir, key);
}

/** Forget cached directory listings and lookup results, e.g. before a forced provider re-detection. */
export function invalidateExecutableLookupCache(): void {
  lookupCacheGeneration += 1;
  windowsDirListings.clear();
  windowsDirInFlight.clear();
  executableLookupCache.clear();
  executableLookupInFlight.clear();
}

function resolveFromWindowsDir(command: string, dir: string, extensions: readonly string[]): string | null {
  const entries = windowsDirEntries(dir);
  if (entries.size === 0) return null;
  const candidateNames = extensions.length > 0 ? extensions.map((ext) => `${command}${ext}`) : [command];
  for (const name of candidateNames) {
    const entry = entries.get(name.toLowerCase());
    if (!entry || entry.isFile === false) continue;
    const candidatePath = path.join(dir, entry.actual);
    if (isExecutableFile(candidatePath)) return candidatePath;
  }
  return null;
}

async function resolveFromWindowsDirAsync(
  command: string,
  dir: string,
  extensions: readonly string[],
): Promise<string | null> {
  const entries = await windowsDirEntriesAsync(dir);
  if (entries.size === 0) return null;
  const candidateNames = extensions.length > 0 ? extensions.map((ext) => `${command}${ext}`) : [command];
  for (const name of candidateNames) {
    const entry = entries.get(name.toLowerCase());
    if (!entry || entry.isFile === false) continue;
    const candidatePath = path.join(dir, entry.actual);
    if (await isExecutableFileAsync(candidatePath)) return candidatePath;
  }
  return null;
}

function resolveFromDirs(
  command: string,
  dirs: Iterable<string>,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (process.platform === "win32") {
    // Windows cannot execute an extension-less file. `npm i -g` drops three
    // shims side by side — `codex` (a `#!/bin/sh` script for Git Bash),
    // `codex.cmd` and `codex.ps1` — and only the latter two are launchable
    // here. Trying `path.join(dir, command)` first therefore handed callers the
    // sh script: ADE's own spawns survived it because `resolveCliSpawnInvocation`
    // wraps extension-less commands in `cmd.exe`, which re-applies PATHEXT, but
    // every consumer that spawns the resolved path directly (the Claude Agent
    // SDK via `pathToClaudeCodeExecutable`, node-pty, provider SDKs) gets ENOENT.
    // Resolve the way Windows does: PATHEXT only, in PATHEXT order, reported
    // in the casing on disk (case-insensitive match, so a case-sensitive
    // directory resolves too).
    const extensions = path.extname(command).length > 0 ? [] : windowsExecutableExtensions(env);
    for (const dir of dirs) {
      const resolved = resolveFromWindowsDir(command, dir, extensions);
      if (resolved) return resolved;
    }
    return null;
  }

  // On other platforms the bare name is the executable.
  for (const dir of dirs) {
    const candidatePath = path.join(dir, command);
    if (isExecutableFile(candidatePath)) return candidatePath;
  }
  return null;
}

async function resolveFromDirAsync(
  command: string,
  dir: string,
  windowsExtensions: readonly string[],
): Promise<string | null> {
  if (process.platform === "win32") {
    return await resolveFromWindowsDirAsync(command, dir, windowsExtensions);
  }
  const candidatePath = path.join(dir, command);
  return (await isExecutableFileAsync(candidatePath)) ? candidatePath : null;
}

export function splitPathEntries(pathValue: string | undefined): string[] {
  if (!pathValue) return [];
  return uniqueNonEmpty(pathValue.split(pathListDelimiter()));
}

export function mergePathEntries(...values: Array<string | undefined | null>): string {
  return uniqueNonEmpty(values.flatMap((value) => splitPathEntries(value ?? undefined))).join(pathListDelimiter());
}

export function augmentPathWithKnownCliDirs(
  pathValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return mergePathEntries(
    pathValue,
    ...["claude", "codex", "agent", "cursor-agent", "droid", "opencode"].map((command) =>
      getKnownBinDirs(command, env).join(pathListDelimiter())),
  );
}

function shellProbeKey(shellPath: string, shellFlag: "-lc" | "-ic", home: string): string {
  return [shellPath, shellFlag, home].join(SHELL_PATH_KEY_SEPARATOR);
}

function readShellPath(
  shellPath: string,
  shellFlag: "-lc" | "-ic",
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  nonBlocking = false,
): string | null {
  const source = env ?? process.env;
  // Keyed on the shell and HOME (where its rc files live), not on PATH: callers
  // pass the augmented PATH back in, so a PATH key missed on every such call and
  // spawned a login shell synchronously. The inherited PATH is still merged in
  // fresh by augmentProcessPathWithShellAndKnownCliDirs, so a PATH change shows
  // up at once; only what the shell itself adds waits for the TTL.
  const key = shellProbeKey(shellPath, shellFlag, source.HOME ?? "");
  // Once a shell has answered, never wait on it again: an expired answer is
  // returned as is while one background probe replaces it. Re-probing
  // synchronously at expiry spawned a login (and interactive) shell on the
  // brain's event loop exactly when agents were busy, with up to a second of
  // timeout each.
  const cached = shellPathCache.get(key);
  if (cached) {
    if (Date.now() - cached.at >= ENVIRONMENT_PROBE_TTL_MS) {
      refreshShellPathInBackground(key, shellPath, shellFlag, timeoutMs, env);
    }
    return cached.value.path;
  }
  // A null is a timeout or a broken rc file -- most likely under exactly the
  // load this cache is for. It is not kept as an answer, but for a short while
  // the retry runs in the background instead of synchronously on every agent
  // env build: a timing-out shell blocked the brain for its whole timeout each.
  const failedAt = shellPathFailedAt.get(key);
  if (failedAt !== undefined && Date.now() - failedAt < SHELL_PATH_FAILURE_BACKOFF_MS) {
    // At most one background retry per few seconds: a shell that keeps failing
    // is not respawned on every agent env build.
    if (Date.now() - failedAt >= SHELL_PATH_RETRY_GAP_MS) {
      refreshShellPathInBackground(key, shellPath, shellFlag, timeoutMs, env);
    }
    return null;
  }
  if (nonBlocking) {
    // Cold startup: kick off the shell probe asynchronously off the main thread
    // so launch never blocks on login/interactive rc files before the window
    // opens. `onShellPathRefreshed` applies the answer as soon as it arrives.
    refreshShellPathInBackground(key, shellPath, shellFlag, timeoutMs, env);
    return null;
  }
  // If a cold non-blocking startup probe for this exact shell key is already
  // in flight, don't block the event loop by spawning a duplicate sync probe.
  if (shellPathRefreshesInFlight.has(key)) {
    return null;
  }
  const resolved = readShellPathUncached(shellPath, shellFlag, timeoutMs, env);
  if (resolved !== null) {
    rememberProbe(shellPathCache, key, resolved);
    shellPathFailedAt.delete(key);
  } else {
    if (shellPathFailedAt.size >= ENVIRONMENT_PROBE_CACHE_MAX && !shellPathFailedAt.has(key)) shellPathFailedAt.clear();
    shellPathFailedAt.set(key, Date.now());
  }
  return resolved?.path ?? null;
}

/** How long after a failed synchronous shell probe its retries run in the background only. */
const SHELL_PATH_FAILURE_BACKOFF_MS = 30_000;
/** The shortest gap between background retries of a shell probe that failed. */
const SHELL_PATH_RETRY_GAP_MS = 2_000;
const shellPathFailedAt = new Map<string, number>();

/** A shell's PATH answer, as kept across launches by `primeShellPathCache`. */
export type PersistedShellPath = {
  shell: string;
  flag: "-lc" | "-ic";
  home: string;
  value: string;
  /** The shell's config variables; absent in files saved before they were read. */
  env?: ShellConfigEnv;
};

const SHELL_PATH_KEY_SEPARATOR = "\u0000";

/**
 * Seeds the shell PATH cache with the answers an earlier launch saved. They
 * count as expired: the first read returns them at once and starts one
 * background probe that replaces them, so a launch never waits on a login or
 * interactive shell once one answer has been saved. Live answers win.
 */
export function primeShellPathCache(entries: readonly PersistedShellPath[]): void {
  for (const entry of entries) {
    const key = shellProbeKey(entry.shell, entry.flag, entry.home);
    if (!shellPathCache.has(key)) {
      shellPathCache.set(key, { at: 0, value: { path: entry.value, env: sanitizeShellConfigEnv(entry.env) } });
    }
  }
}

/** The shell PATH answers held now, to save for the next launch. */
export function shellPathCacheEntries(): PersistedShellPath[] {
  const entries: PersistedShellPath[] = [];
  for (const [key, { value }] of shellPathCache) {
    const [shell, flag, home] = key.split(SHELL_PATH_KEY_SEPARATOR);
    if (flag !== "-lc" && flag !== "-ic") continue;
    entries.push({
      shell: shell ?? "",
      flag,
      home: home ?? "",
      value: value.path,
      ...(Object.keys(value.env).length > 0 ? { env: value.env } : {}),
    });
  }
  return entries;
}

/** The file in the app's user data that keeps the shells' PATH answers across launches. */
export const SHELL_PATH_CACHE_FILE = "shell-path-cache.json";
const SHELL_PATH_CACHE_MAX_BYTES = 256 * 1024;

export function readSavedShellPaths(cacheFile: string): PersistedShellPath[] {
  try {
    if (fs.statSync(cacheFile).size > SHELL_PATH_CACHE_MAX_BYTES) return [];
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is PersistedShellPath =>
      entry != null
      && typeof entry === "object"
      && typeof entry.shell === "string"
      && (entry.flag === "-lc" || entry.flag === "-ic")
      && typeof entry.home === "string"
      && typeof entry.value === "string"
      && entry.value.length > 0)
      .map((entry) => {
        // A malformed `env` drops only the env, never the PATH answer.
        const env = sanitizeShellConfigEnv(entry.env);
        const { env: _ignored, ...rest } = entry;
        return Object.keys(env).length > 0 ? { ...rest, env } : rest;
      });
  } catch (error) {
    // No file yet is the first launch; anything else is worth a line.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      captureError(error, { fingerprint: ["shell-path-cache", "read"] });
    }
    return [];
  }
}

/** Writes the shell PATH answers when they differ from the saved ones. Best effort. */
export function saveShellPaths(cacheFile: string): void {
  try {
    const entries = shellPathCacheEntries();
    if (entries.length === 0) return;
    const serialized = JSON.stringify(entries);
    try {
      if (fs.readFileSync(cacheFile, "utf8") === serialized) return;
    } catch {
      // Nothing saved yet.
    }
    writeFileAtomic(cacheFile, serialized, { renameOnly: true });
  } catch (error) {
    // The next launch probes the shells itself.
    captureError(error, { fingerprint: ["shell-path-cache", "write"] });
  }
}

const shellPathRefreshListeners = new Set<() => void>();

/** Called after a background probe replaced a shell PATH answer with a different one. */
export function onShellPathRefreshed(listener: () => void): () => void {
  shellPathRefreshListeners.add(listener);
  return () => shellPathRefreshListeners.delete(listener);
}

const shellPathRefreshesInFlight = new Map<string, Promise<void>>();

function refreshShellPathInBackground(
  key: string,
  shellPath: string,
  shellFlag: "-lc" | "-ic",
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const existing = shellPathRefreshesInFlight.get(key);
  if (existing) return existing;
  let settled = false;
  const promise = new Promise<void>((resolve) => {
    const finish = (): void => {
      settled = true;
      shellPathRefreshesInFlight.delete(key);
      resolve();
    };
    try {
      const child = execFile(
        shellPath,
        shellPathProbeArgs(shellFlag),
        { encoding: "utf-8", env, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true },
        (_error, stdout) => {
          const resolved = parseShellPathProbeOutput(stdout);
          const entry = shellPathCache.get(key);
          // A failed refresh keeps the last answer; it is tried again after
          // another TTL rather than on every call.
          if (resolved !== null) {
            rememberProbe(shellPathCache, key, resolved);
            shellPathFailedAt.delete(key);
          } else if (entry) entry.at = Date.now();
          // A shell that never answers (including a cold non-blocking startup
          // probe) records its failure timestamp so retries stay on backoff
          // instead of respawning on every call.
          else {
            if (shellPathFailedAt.size >= ENVIRONMENT_PROBE_CACHE_MAX && !shellPathFailedAt.has(key)) {
              shellPathFailedAt.clear();
            }
            shellPathFailedAt.set(key, Date.now());
          }
          if (resolved !== null && !sameShellProbeAnswer(resolved, entry?.value)) {
            for (const listener of shellPathRefreshListeners) {
              try {
                listener();
              } catch (error) {
                // A listener's failure must not stop the others.
                captureError(error, { fingerprint: ["shell-path-cache", "refresh-listener"] });
              }
            }
          }
          finish();
        },
      );
      // execFile cannot take `stdio`; an rc file that reads stdin must see EOF,
      // as it does from the synchronous probe, not wait out the timeout.
      child.stdin?.end();
    } catch {
      finish();
    }
  });
  if (!settled) shellPathRefreshesInFlight.set(key, promise);
  return promise;
}

async function readShellPathAsync(
  shellPath: string,
  shellFlag: "-lc" | "-ic",
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const source = env ?? process.env;
  const key = shellProbeKey(shellPath, shellFlag, source.HOME ?? "");
  const cached = shellPathCache.get(key);
  if (cached) {
    if (Date.now() - cached.at >= ENVIRONMENT_PROBE_TTL_MS) {
      void refreshShellPathInBackground(key, shellPath, shellFlag, timeoutMs, env);
    }
    return cached.value.path;
  }
  const failedAt = shellPathFailedAt.get(key);
  if (failedAt !== undefined && Date.now() - failedAt < SHELL_PATH_FAILURE_BACKOFF_MS) {
    if (Date.now() - failedAt >= SHELL_PATH_RETRY_GAP_MS) {
      void refreshShellPathInBackground(key, shellPath, shellFlag, timeoutMs, env);
    }
    return null;
  }
  await refreshShellPathInBackground(key, shellPath, shellFlag, timeoutMs, env);
  return shellPathCache.get(key)?.value.path ?? null;
}

function shellPathProbeArgs(shellFlag: "-lc" | "-ic"): string[] {
  // One printf, one spawn: PATH, then the config variables split by \037.
  // Use `${VAR:-}` so profiles with `set -u` (`nounset`) do not abort before
  // printf runs when an optional config variable is unset.
  const envFormat = SHELL_CONFIG_ENV_NAMES.map(() => "%s").join("\\037");
  const envArgs = SHELL_CONFIG_ENV_NAMES.map((name) => `"\${${name}:-}"`).join(" ");
  return [
    shellFlag,
    `printf '${PATH_MARKER_START}%s${PATH_MARKER_END}${ENV_MARKER_START}${envFormat}${ENV_MARKER_END}' "\${PATH:-}" ${envArgs}`,
  ];
}

function sanitizeShellConfigEnv(raw: unknown): ShellConfigEnv {
  const env: ShellConfigEnv = {};
  if (raw == null || typeof raw !== "object") return env;
  for (const name of SHELL_CONFIG_ENV_NAMES) {
    const value = (raw as Record<string, unknown>)[name];
    if (typeof value === "string" && value.trim().length > 0) env[name] = value;
  }
  return env;
}

function sameShellProbeAnswer(a: ShellProbeAnswer, b: ShellProbeAnswer | undefined): boolean {
  if (!b || a.path !== b.path) return false;
  return SHELL_CONFIG_ENV_NAMES.every((name) => a.env[name] === b.env[name]);
}

function parseShellPathProbeOutput(raw: string): ShellProbeAnswer | null {
  const startIdx = raw.indexOf(PATH_MARKER_START);
  const endIdx = raw.indexOf(PATH_MARKER_END, startIdx + PATH_MARKER_START.length);
  if (startIdx === -1 || endIdx === -1) return null;
  const resolved = raw.slice(startIdx + PATH_MARKER_START.length, endIdx).trim();
  if (resolved.length === 0) return null;
  const env: ShellConfigEnv = {};
  const envStart = raw.indexOf(ENV_MARKER_START, endIdx);
  const envEnd = envStart === -1 ? -1 : raw.indexOf(ENV_MARKER_END, envStart + ENV_MARKER_START.length);
  const values = envStart !== -1 && envEnd !== -1
    ? raw.slice(envStart + ENV_MARKER_START.length, envEnd).split(ENV_VALUE_SEPARATOR)
    : [];
  // A shell whose printf does not turn \037 into a separator answers one
  // unsplit string; its env is dropped rather than misassigned.
  if (values.length === SHELL_CONFIG_ENV_NAMES.length) {
    SHELL_CONFIG_ENV_NAMES.forEach((name, index) => {
      const value = values[index];
      if (value && value.trim().length > 0) env[name] = value;
    });
  }
  return { path: resolved, env };
}

function readShellPathUncached(
  shellPath: string,
  shellFlag: "-lc" | "-ic",
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): ShellProbeAnswer | null {
  try {
    const raw = execFileSync(
      shellPath,
      shellPathProbeArgs(shellFlag),
      {
        encoding: "utf-8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        // SIGTERM can be ignored, and this synchronous call then waits for as
        // long as the shell likes. Only SIGKILL holds the timeout.
        killSignal: "SIGKILL",
        windowsHide: true,
      },
    );
    return parseShellPathProbeOutput(raw);
  } catch (error) {
    // A slow rc file that had already printed PATH still answered.
    const stdout = (error as { stdout?: unknown } | null)?.stdout;
    return typeof stdout === "string" ? parseShellPathProbeOutput(stdout) : null;
  }
}

export function augmentProcessPathWithShellAndKnownCliDirs(args?: {
  env?: NodeJS.ProcessEnv;
  includeInteractiveShell?: boolean;
  timeoutMs?: number;
  /**
   * Put the shell's entries (interactive, then login) ahead of `env`'s PATH,
   * the order the user's own terminal ends up with. For a plain `/bin/sh` that
   * never runs the rc files, so `/usr/local/bin/node` does not shadow the
   * version manager's Node. Ignored on Windows.
   */
  preferShellOrder?: boolean;
  /**
   * Never block the calling thread with synchronous shell spawns on a cold
   * cache miss: return the inherited PATH + known CLI dirs immediately and
   * kick off background probes that fire `onShellPathRefreshed` when done.
   */
  nonBlocking?: boolean;
}): string {
  const env = args?.env ?? process.env;

  if (process.platform === "win32") {
    // Windows has no direct `sh -ic` equivalent here; includeInteractiveShell
    // and timeoutMs are intentionally ignored in favor of env PATH, the
    // known CLI dirs, and the persisted (registry) PATH. The persisted entries
    // go last so existing precedence is unchanged; they are what lets a CLI
    // installed while ADE runs, and its own child processes, resolve without
    // restarting ADE.
    return mergePathEntries(
      augmentPathWithKnownCliDirs(getPathEnvValue(env), env),
      cachedWindowsPersistedPathDirs().join(pathListDelimiter()),
    );
  }

  if (process.platform !== "darwin" && process.platform !== "linux") {
    return getPathEnvValue(env) ?? process.env.PATH ?? "";
  }

  const shellPath = env.SHELL?.trim() || "/bin/sh";
  const timeoutMs = args?.timeoutMs ?? 1_000;
  const nonBlocking = args?.nonBlocking === true;
  const loginPath = readShellPath(shellPath, "-lc", timeoutMs, env, nonBlocking);
  const interactivePath = args?.includeInteractiveShell
    ? readShellPath(shellPath, "-ic", timeoutMs, env, nonBlocking)
    : null;

  return augmentPathWithKnownCliDirs(
    args?.preferShellOrder
      ? mergePathEntries(interactivePath, loginPath, getPathEnvValue(env))
      : mergePathEntries(getPathEnvValue(env), loginPath, interactivePath),
    env,
  );
}

/**
 * Async counterpart to {@link augmentProcessPathWithShellAndKnownCliDirs}: on a
 * cold macOS/Linux cache miss, awaits the off-thread `execFile` probe instead
 * of either freezing the event loop (`execFileSync`) or returning an incomplete
 * PATH before user tools (nvm, Homebrew, etc.) are discovered.
 */
export async function augmentProcessPathWithShellAndKnownCliDirsAsync(args?: {
  env?: NodeJS.ProcessEnv;
  includeInteractiveShell?: boolean;
  timeoutMs?: number;
  preferShellOrder?: boolean;
}): Promise<string> {
  const env = args?.env ?? process.env;
  await readNpmPrefixBinDirsAsync(env);
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return augmentProcessPathWithShellAndKnownCliDirs(args);
  }
  const shellPath = env.SHELL?.trim() || "/bin/sh";
  const timeoutMs = args?.timeoutMs ?? 1_000;
  const [loginPath, interactivePath] = await Promise.all([
    readShellPathAsync(shellPath, "-lc", timeoutMs, env),
    args?.includeInteractiveShell
      ? readShellPathAsync(shellPath, "-ic", timeoutMs, env)
      : Promise.resolve(null),
  ]);
  return augmentPathWithKnownCliDirs(
    args?.preferShellOrder
      ? mergePathEntries(interactivePath, loginPath, getPathEnvValue(env))
      : mergePathEntries(getPathEnvValue(env), loginPath, interactivePath),
    env,
  );
}

/**
 * The config variables (`SHELL_CONFIG_ENV_NAMES`) the user's shells set, from
 * the answers `augmentProcessPathWithShellAndKnownCliDirs` already holds. It
 * never spawns a shell. The interactive shell's value wins, as it runs after
 * the login profile in a terminal. Empty on Windows and before any answer.
 */
export function readCachedShellConfigEnv(args?: { env?: NodeJS.ProcessEnv }): ShellConfigEnv {
  if (process.platform !== "darwin" && process.platform !== "linux") return {};
  const env = args?.env ?? process.env;
  const shellPath = env.SHELL?.trim() || "/bin/sh";
  const home = env.HOME ?? "";
  const login = shellPathCache.get(shellProbeKey(shellPath, "-lc", home))?.value.env;
  const interactive = shellPathCache.get(shellProbeKey(shellPath, "-ic", home))?.value.env;
  return { ...login, ...interactive };
}

/**
 * Puts the shell's config variables into `target` (the process env), except
 * one `launchEnv` set: an explicit launch value always wins. `applied` keeps
 * what earlier calls set, so a variable the profile no longer sets is taken
 * back only if it still holds the value this set.
 */
export function applyShellConfigEnv(args: {
  target: NodeJS.ProcessEnv;
  launchEnv: NodeJS.ProcessEnv;
  shellEnv: ShellConfigEnv;
  applied: ShellConfigEnv;
}): void {
  const { target, launchEnv, shellEnv, applied } = args;
  for (const name of SHELL_CONFIG_ENV_NAMES) {
    if (launchEnv[name]?.trim()) continue;
    const value = shellEnv[name];
    if (value) {
      target[name] = value;
      applied[name] = value;
    } else if (applied[name] !== undefined) {
      if (target[name] === applied[name]) delete target[name];
      delete applied[name];
    }
  }
}

export function resolveExecutableFromKnownLocations(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedExecutable | null {
  return executableCandidatesFromKnownLocations(command, env).next().value ?? null;
}

function executableLookupKey(
  mode: "first" | "all",
  command: string,
  env: NodeJS.ProcessEnv,
  knownDirs: readonly string[],
  persistedDirs: readonly string[],
): string {
  const pathEnv = getPathEnvValue(env) ?? "";
  const homeDir = getHomeDir(env);
  const pathext = process.platform === "win32" ? (env.PATHEXT ?? "") : "";
  return [
    mode,
    process.platform,
    String(lookupCacheGeneration),
    command,
    homeDir,
    pathext,
    pathEnv,
    knownDirs.join("\0"),
    persistedDirs.join("\0"),
  ].join("\u001f");
}

function rememberExecutableLookup(key: string, value: ResolvedExecutable[], generation: number): void {
  if (generation !== lookupCacheGeneration) return;
  if (executableLookupCache.size >= EXECUTABLE_LOOKUP_CACHE_MAX && !executableLookupCache.has(key)) {
    const oldest = executableLookupCache.keys().next().value;
    if (oldest !== undefined) executableLookupCache.delete(oldest);
  }
  executableLookupCache.set(key, { expiresAt: Date.now() + EXECUTABLE_LOOKUP_TTL_MS, value });
}

async function resolveExecutableCandidatesAsyncInternal(
  command: string,
  env: NodeJS.ProcessEnv,
  stopAfterFirst: boolean,
): Promise<ResolvedExecutable[]> {
  // Pre-warm `.npmrc` off-thread before `getKnownBinDirs` reads it.
  await readNpmPrefixBinDirsAsync(env);
  const knownDirs = getKnownBinDirs(command, env);
  const persistedDirs = cachedWindowsPersistedPathDirs();
  const mode = stopAfterFirst ? "first" : "all";
  const key = executableLookupKey(mode, command, env, knownDirs, persistedDirs);
  const now = Date.now();
  const cached = executableLookupCache.get(key);
  if (cached && cached.expiresAt > now) {
    executableLookupCache.delete(key);
    executableLookupCache.set(key, cached);
    return [...cached.value];
  }
  // If an "all" lookup is already cached and fresh, a "first" lookup can reuse it directly.
  if (stopAfterFirst) {
    const allKey = executableLookupKey("all", command, env, knownDirs, persistedDirs);
    const cachedAll = executableLookupCache.get(allKey);
    if (cachedAll && cachedAll.expiresAt > now) {
      return cachedAll.value.length > 0 ? [cachedAll.value[0]!] : [];
    }
  }
  const inFlight = executableLookupInFlight.get(key);
  if (inFlight) return [...(await inFlight)];

  const generation = lookupCacheGeneration;
  const promise = (async (): Promise<ResolvedExecutable[]> => {
    const seen = new Set<string>();
    const results: ResolvedExecutable[] = [];
    const windowsExtensions = process.platform === "win32" && path.extname(command).length === 0
      ? windowsExecutableExtensions(env)
      : [];
    const pushIfNew = (candidatePath: string | null, source: ResolutionSource): boolean => {
      if (!candidatePath || seen.has(candidatePath)) return false;
      seen.add(candidatePath);
      results.push({ path: candidatePath, source });
      return true;
    };

    const groups: Array<{ dirs: readonly string[]; source: ResolutionSource }> = [
      { dirs: splitPathEntries(getPathEnvValue(env)), source: "path" },
      { dirs: knownDirs, source: "known-dir" },
      { dirs: persistedDirs, source: "path" },
    ];

    for (const group of groups) {
      for (const dir of group.dirs) {
        const candidate = await resolveFromDirAsync(command, dir, windowsExtensions);
        if (pushIfNew(candidate, group.source) && stopAfterFirst) {
          rememberExecutableLookup(key, results, generation);
          return results;
        }
      }
    }
    rememberExecutableLookup(key, results, generation);
    return results;
  })().finally(() => {
    if (executableLookupInFlight.get(key) === promise) {
      executableLookupInFlight.delete(key);
    }
  });

  executableLookupInFlight.set(key, promise);
  return [...(await promise)];
}

/**
 * Async counterpart to {@link resolveExecutableCandidatesFromKnownLocations}:
 * probes PATH and known directories off the event loop with in-flight
 * deduplication and short-TTL caching (full Windows parity).
 */
export async function resolveExecutableCandidatesFromKnownLocationsAsync(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedExecutable[]> {
  return await resolveExecutableCandidatesAsyncInternal(command, env, false);
}

/**
 * Async counterpart to {@link resolveExecutableFromKnownLocations}: stops at
 * the first matching executable, deduplicates concurrent lookups, and caches
 * results for a short TTL.
 */
export async function resolveExecutableFromKnownLocationsAsync(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedExecutable | null> {
  const found = await resolveExecutableCandidatesAsyncInternal(command, env, true);
  return found[0] ?? null;
}

/**
 * Pre-warms Windows directory listings off the event loop so subsequent
 * synchronous executable probes (e.g. provider detection passes) hit memory
 * instead of calling `fs.readdirSync` on the Brain main thread.
 */
export async function warmExecutableDirCacheAsync(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (process.platform !== "win32") return;
  await readNpmPrefixBinDirsAsync(env);
  const dirs = uniqueNonEmpty([
    ...splitPathEntries(getPathEnvValue(env)),
    ...["claude", "codex", "cursor-agent", "droid", "opencode", "git", "gh"].flatMap((command) =>
      getWindowsKnownBinDirs(env, command)),
    ...cachedWindowsPersistedPathDirs(),
  ]);
  const CONCURRENCY = 8;
  for (let index = 0; index < dirs.length; index += CONCURRENCY) {
    await Promise.all(dirs.slice(index, index + CONCURRENCY).map((dir) => windowsDirEntriesAsync(dir)));
  }
}

import { execFile } from "node:child_process";
import fs from "node:fs";

import type { EditorTarget } from "../../../shared/editorTargets";
import { compareTextNatural } from "../../../shared/formatting";
import {
  resolveTrustedWindowsTool,
  TrustedWindowsToolError,
} from "../../../../../ade-cli/src/lib/trustedWindowsTools";

/**
 * Windows editors do not all put a shim on PATH. The system VS Code installer
 * registers `Code.exe` under `%ProgramFiles%`, the user installer under
 * `%LOCALAPPDATA%\Programs`, and JetBrains Toolbox installs under
 * `%LOCALAPPDATA%\JetBrains\Toolbox\apps\<Product>\ch-*\`. `where.exe` only
 * sees PATH, so discovery has to look at those locations and at the uninstall
 * registry keys too — otherwise "Open in <editor>" silently disappears for a
 * perfectly normal Windows install.
 *
 * This module is read-only: it lists directories, checks file existence, and
 * runs `reg query` against the machine and per-user uninstall keys.
 * It never launches a GUI and never asks for permission. Every path is required
 * to be an absolute Windows path matching the target's expected executable
 * names and verified to exist before it is returned, so a wrong guess yields
 * "not installed", not a false positive or a CWD lookup.
 */

export type WindowsRegistryApp = {
  displayName: string;
  installLocation?: string;
  displayIcon?: string;
};

type WindowsEditorSpec = {
  /** Case-insensitive substrings matched against the uninstall `DisplayName`. */
  displayNames: readonly string[];
  /** Folder names looked for directly under the install base directories. */
  dirNames: readonly string[];
  /** Executable file names, checked at the folder root and under `bin\`. */
  exeNames: readonly string[];
  /** JetBrains Toolbox product folder names containing `ch-<build>` releases. */
  toolboxProducts?: readonly string[];
  /** Folder-name prefixes under `<ProgramFiles>\JetBrains` (system JetBrains installs). */
  jetbrainsDirPrefixes?: readonly string[];
};

const WINDOWS_EDITOR_SPECS: Partial<Record<EditorTarget, WindowsEditorSpec>> = {
  vscode: {
    displayNames: ["Visual Studio Code"],
    dirNames: ["Microsoft VS Code", "Visual Studio Code"],
    exeNames: ["Code.exe"],
  },
  "vscode-insiders": {
    displayNames: ["Visual Studio Code - Insiders"],
    dirNames: ["Microsoft VS Code Insiders", "Visual Studio Code - Insiders"],
    exeNames: ["Code - Insiders.exe"],
  },
  vscodium: {
    displayNames: ["VSCodium"],
    dirNames: ["VSCodium"],
    exeNames: ["VSCodium.exe"],
  },
  cursor: {
    displayNames: ["Cursor"],
    dirNames: ["Cursor"],
    exeNames: ["Cursor.exe"],
  },
  zed: {
    displayNames: ["Zed"],
    dirNames: ["Zed"],
    exeNames: ["zed.exe", "Zed.exe"],
  },
  zeditor: {
    displayNames: ["Zed"],
    dirNames: ["Zed"],
    exeNames: ["zed.exe", "Zed.exe"],
  },
  windsurf: {
    displayNames: ["Windsurf"],
    dirNames: ["Windsurf"],
    exeNames: ["Windsurf.exe"],
  },
  trae: {
    displayNames: ["Trae"],
    dirNames: ["Trae"],
    exeNames: ["Trae.exe"],
  },
  kiro: {
    displayNames: ["Kiro"],
    dirNames: ["Kiro"],
    exeNames: ["Kiro.exe"],
  },
  antigravity: {
    displayNames: ["Antigravity"],
    dirNames: ["Antigravity"],
    exeNames: ["Antigravity.exe"],
  },
  "sublime-text": {
    displayNames: ["Sublime Text"],
    dirNames: ["Sublime Text", "Sublime Text 3", "Sublime Text 4"],
    exeNames: ["sublime_text.exe"],
  },
  fleet: {
    displayNames: ["JetBrains Fleet", "Fleet"],
    dirNames: [],
    exeNames: ["fleet64.exe", "fleet.exe"],
    toolboxProducts: ["Fleet"],
  },
  "intellij-idea": {
    displayNames: ["IntelliJ IDEA"],
    dirNames: [],
    exeNames: ["idea64.exe", "idea.exe"],
    toolboxProducts: ["IDEA-U", "IDEA-C", "IntelliJIdea"],
    jetbrainsDirPrefixes: ["IntelliJ IDEA"],
  },
  webstorm: {
    displayNames: ["WebStorm"],
    dirNames: [],
    exeNames: ["webstorm64.exe", "webstorm.exe"],
    toolboxProducts: ["WebStorm"],
    jetbrainsDirPrefixes: ["WebStorm"],
  },
  "android-studio": {
    displayNames: ["Android Studio"],
    dirNames: ["Android Studio"],
    exeNames: ["studio64.exe", "studio.exe"],
    jetbrainsDirPrefixes: ["Android Studio"],
  },
};

export function windowsEditorSpec(target: EditorTarget): WindowsEditorSpec | null {
  return WINDOWS_EDITOR_SPECS[target] ?? null;
}

export type WindowsEditorInstallIo = {
  env: NodeJS.ProcessEnv;
  pathExists: (target: string) => boolean;
  listDir: (dir: string) => readonly string[];
  registryApps: readonly WindowsRegistryApp[];
};

function winJoin(...parts: string[]): string {
  return parts
    .map((part, index) => (
      index === 0
        ? part.replace(/[\\/]+$/, "")
        : part.replace(/^[\\/]+|[\\/]+$/g, "")
    ))
    .join("\\");
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function pathBasenameWindows(target: string): string {
  const normalized = target.replace(/[\\/]+$/, "");
  const sep = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  return sep >= 0 ? normalized.slice(sep + 1) : normalized;
}

function isWindowsAbsolutePath(candidate: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(candidate);
}

function isExpectedExecutable(candidate: string, spec: WindowsEditorSpec): boolean {
  const base = pathBasenameWindows(candidate).toLowerCase();
  return spec.exeNames.some((exeName) => exeName.toLowerCase() === base);
}

/**
 * Case-insensitive token match requiring non-letter/non-digit boundaries around
 * `token`, so short names like `"zed"` match `"Zed 0.175"` or `"Zed (User)"`
 * without hijacking unrelated apps such as `"Optimized Audio Driver"`.
 */
function matchesDisplayNameToken(displayName: string, token: string): boolean {
  let offset = 0;
  while (offset <= displayName.length - token.length) {
    const idx = displayName.indexOf(token, offset);
    if (idx < 0) return false;
    const before = idx > 0 ? displayName[idx - 1]! : "";
    const after = idx + token.length < displayName.length ? displayName[idx + token.length]! : "";
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
    offset = idx + 1;
  }
  return false;
}

function firstExisting(candidates: readonly (string | null)[], io: WindowsEditorInstallIo): string | null {
  for (const candidate of candidates) {
    if (candidate && io.pathExists(candidate)) return candidate;
  }
  return null;
}

function findExecutableInDir(
  dir: string,
  spec: WindowsEditorSpec,
  io: WindowsEditorInstallIo,
): string | null {
  const candidates: Array<string | null> = [];
  for (const exeName of spec.exeNames) {
    candidates.push(winJoin(dir, exeName));
    candidates.push(winJoin(dir, "bin", exeName));
  }
  return firstExisting(candidates, io);
}

function listDirSafe(dir: string, io: WindowsEditorInstallIo): readonly string[] {
  try {
    return io.listDir(dir);
  } catch {
    return [];
  }
}

function findMatchingChild(
  dir: string,
  names: readonly string[],
  io: WindowsEditorInstallIo,
): string | null {
  const entries = listDirSafe(dir, io);
  for (const name of names) {
    const wanted = name.toLowerCase();
    const match = entries.find((entry) => entry.toLowerCase() === wanted);
    if (match) return winJoin(dir, match);
  }
  return null;
}

function findViaProgramDirs(
  spec: WindowsEditorSpec,
  io: WindowsEditorInstallIo,
): string | null {
  if (spec.dirNames.length === 0) return null;
  const bases = [
    io.env.ProgramFiles?.trim(),
    io.env["ProgramFiles(x86)"]?.trim(),
    io.env.LOCALAPPDATA?.trim() ? winJoin(io.env.LOCALAPPDATA.trim(), "Programs") : undefined,
  ].filter((base): base is string => Boolean(base));
  for (const base of bases) {
    const dir = findMatchingChild(base, spec.dirNames, io);
    if (!dir) continue;
    const exe = findExecutableInDir(dir, spec, io);
    if (exe) return exe;
  }
  return null;
}

function findViaJetBrainsDirs(
  spec: WindowsEditorSpec,
  io: WindowsEditorInstallIo,
): string | null {
  if (!spec.jetbrainsDirPrefixes?.length) return null;
  const bases = [
    io.env.ProgramFiles?.trim(),
    io.env["ProgramFiles(x86)"]?.trim(),
  ].filter((base): base is string => Boolean(base));
  for (const base of bases) {
    const jetbrainsDir = winJoin(base, "JetBrains");
    const entries = listDirSafe(jetbrainsDir, io);
    for (const prefix of spec.jetbrainsDirPrefixes) {
      const wanted = prefix.toLowerCase();
      const match = entries.find((entry) => entry.toLowerCase().startsWith(wanted));
      if (!match) continue;
      const exe = findExecutableInDir(winJoin(jetbrainsDir, match), spec, io);
      if (exe) return exe;
    }
  }
  return null;
}

function findViaJetBrainsToolbox(
  spec: WindowsEditorSpec,
  io: WindowsEditorInstallIo,
): string | null {
  if (!spec.toolboxProducts?.length) return null;
  const localAppData = io.env.LOCALAPPDATA?.trim();
  if (!localAppData) return null;
  const appsDir = winJoin(localAppData, "JetBrains", "Toolbox", "apps");
  for (const product of spec.toolboxProducts) {
    const productDir = winJoin(appsDir, product);
    const channels = listDirSafe(productDir, io)
      .filter((entry) => /^ch-/i.test(entry))
      .sort(compareTextNatural);
    for (const channel of channels) {
      const channelDir = winJoin(productDir, channel);
      const directExe = findExecutableInDir(channelDir, spec, io);
      if (directExe) return directExe;
      // Toolbox 1.x stores builds under `ch-0\<build>\bin\<exe>`; prefer the newest build.
      const builds = listDirSafe(channelDir, io)
        .filter((entry) => entry.length > 0 && !entry.startsWith(".") && !/\.plugins$/i.test(entry))
        .sort((a, b) => compareTextNatural(b, a));
      for (const build of builds) {
        const exe = findExecutableInDir(winJoin(channelDir, build), spec, io);
        if (exe) return exe;
      }
    }
  }
  return null;
}

function stripDisplayIcon(displayIcon: string): string {
  let value = displayIcon.trim();
  if (value.startsWith('"')) {
    const closing = value.indexOf('"', 1);
    value = closing > 0 ? value.slice(1, closing) : value.slice(1);
  }
  // Icon indices (e.g. `,0` or `,-1`) can sit either outside or inside outer quotes.
  return value.replace(/,\s*-?\d+\s*$/, "").trim();
}

function findViaRegistry(
  spec: WindowsEditorSpec,
  io: WindowsEditorInstallIo,
): string | null {
  for (const app of matchingRegistryAppsForSpec(spec, io.registryApps)) {
    if (app.installLocation) {
      const installDir = stripOuterQuotes(app.installLocation);
      if (installDir && isWindowsAbsolutePath(installDir)) {
        const exe = findExecutableInDir(installDir, spec, io);
        if (exe) return exe;
      }
    }
    if (app.displayIcon) {
      const icon = stripDisplayIcon(app.displayIcon);
      if (icon && isWindowsAbsolutePath(icon) && isExpectedExecutable(icon, spec) && io.pathExists(icon)) {
        return icon;
      }
    }
  }
  return null;
}

function matchingRegistryAppsForSpec(
  spec: WindowsEditorSpec,
  apps: readonly WindowsRegistryApp[],
): WindowsRegistryApp[] {
  const ownNames = spec.displayNames.map((name) => name.toLowerCase());
  const allNames = Object.values(WINDOWS_EDITOR_SPECS)
    .flatMap((entry) => entry.displayNames.map((name) => name.toLowerCase()));
  const exactMatches: WindowsRegistryApp[] = [];
  const tokenMatches: Array<{ app: WindowsRegistryApp; nameLength: number }> = [];
  for (const app of apps) {
    const displayName = app.displayName.toLowerCase();
    if (ownNames.includes(displayName)) {
      exactMatches.push(app);
      continue;
    }
    const matched = ownNames
      .filter((name) => matchesDisplayNameToken(displayName, name))
      .sort((a, b) => b.length - a.length)[0];
    if (!matched) continue;
    const claimedByMoreSpecific = allNames.some(
      (name) => name.length > matched.length && matchesDisplayNameToken(displayName, name),
    );
    if (claimedByMoreSpecific) continue;
    tokenMatches.push({ app, nameLength: matched.length });
  }
  tokenMatches.sort((a, b) => b.nameLength - a.nameLength);
  return [...exactMatches, ...tokenMatches.map((entry) => entry.app)];
}

/**
 * Pick the uninstall entry that belongs to `spec`.
 *
 * An exact `DisplayName` wins. A word-boundary fallback then ignores an entry
 * that a *more specific* spec names more fully — otherwise matching `"Visual
 * Studio Code"` inside `"Visual Studio Code - Insiders"` would report a phantom
 * `vscode` on an Insiders-only machine.
 */
export function findRegistryAppForSpec(
  spec: WindowsEditorSpec,
  apps: readonly WindowsRegistryApp[],
): WindowsRegistryApp | null {
  return matchingRegistryAppsForSpec(spec, apps)[0] ?? null;
}

/**
 * Resolve one editor's launching executable from Windows install locations.
 *
 * Pure given the injected IO, so the resolution rules are tested without a
 * Windows host or a real registry. Returns `null` when no verified executable
 * exists anywhere.
 */
export function resolveWindowsEditorExecutable(
  target: EditorTarget,
  io: WindowsEditorInstallIo,
): string | null {
  const spec = windowsEditorSpec(target);
  if (!spec) return null;
  return findViaProgramDirs(spec, io)
    ?? findViaJetBrainsDirs(spec, io)
    ?? findViaJetBrainsToolbox(spec, io)
    ?? findViaRegistry(spec, io);
}

// ── Default (real) IO ────────────────────────────────────────────────────

const UNINSTALL_KEYS = [
  "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];

function queryRegistryKey(key: string): Promise<string> {
  const command = trustedRegCommand();
  if (!command) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(
      command,
      ["query", key, "/s"],
      { windowsHide: true, timeout: 4_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error ? "" : stdout),
    );
  });
}

let cachedTrustedRegCommand: string | null | undefined;

/**
 * The kernel-resolved `reg.exe`, memoized. A bare `reg.exe` lets
 * `CreateProcessW` search the current directory before PATH, which is a
 * code-execution hazard in a worktree (see `processExecution.ts` and
 * `trustedWindowsTools.ts`). A host that refuses the GLOBALROOT lookup returns
 * null, and registry discovery is skipped — the install-dir scan still runs.
 */
export function trustedRegCommand(): string | null {
  if (cachedTrustedRegCommand !== undefined) return cachedTrustedRegCommand;
  try {
    cachedTrustedRegCommand = resolveTrustedWindowsTool("reg");
  } catch (error) {
    if (!(error instanceof TrustedWindowsToolError)) throw error;
    cachedTrustedRegCommand = null;
  }
  return cachedTrustedRegCommand;
}

/** Parse `reg query <key> /s` output into one row per uninstall entry. */
export function parseRegistryUninstallOutput(output: string): WindowsRegistryApp[] {
  const apps: WindowsRegistryApp[] = [];
  let current: { displayName?: string; installLocation?: string; displayIcon?: string } | null = null;
  const flush = () => {
    if (!current?.displayName) return;
    const app: WindowsRegistryApp = { displayName: current.displayName };
    if (current.installLocation) app.installLocation = current.installLocation;
    if (current.displayIcon) app.displayIcon = current.displayIcon;
    apps.push(app);
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^HKEY_/i.test(line)) {
      flush();
      current = {};
      continue;
    }
    if (!current) continue;
    const match = /^(\S+)\s+REG_\w+\s+(.*)$/i.exec(line);
    if (!match) continue;
    const [, name, rawValue] = match;
    const value = rawValue.trim();
    if (!value) continue;
    const field = name.toLowerCase();
    if (field === "displayname") {
      current.displayName = value;
    } else if (field === "installlocation") {
      current.installLocation = value;
    } else if (field === "displayicon") {
      current.displayIcon = value;
    }
  }
  flush();
  return apps;
}

const WINDOWS_EXECUTABLE_TTL_MS = 5 * 60_000;
const windowsExecutableCache = new Map<EditorTarget, { value: string | null; readAt: number }>();
let registryAppsCache: { value: WindowsRegistryApp[]; readAt: number } | null = null;
let registryAppsPromise: Promise<WindowsRegistryApp[]> | null = null;

async function readWindowsRegistryApps(): Promise<WindowsRegistryApp[]> {
  const outputs = await Promise.all(UNINSTALL_KEYS.map((key) => queryRegistryKey(key)));
  return outputs.flatMap((output) => parseRegistryUninstallOutput(output));
}

/**
 * Registry rows with the same TTL as the executable cache. `force` re-reads;
 * otherwise an entry older than the TTL is refreshed once and shared by every
 * concurrent caller.
 */
async function readWindowsRegistryAppsCached(force: boolean): Promise<WindowsRegistryApp[]> {
  if (!force && registryAppsCache && Date.now() - registryAppsCache.readAt < WINDOWS_EXECUTABLE_TTL_MS) {
    return registryAppsCache.value;
  }
  if (!registryAppsPromise) {
    registryAppsPromise = readWindowsRegistryApps()
      .then((value) => {
        registryAppsCache = { value, readAt: Date.now() };
        return value;
      })
      .finally(() => {
        registryAppsPromise = null;
      });
  }
  return registryAppsPromise;
}

/**
 * `resolveWindowsEditorExecutable` against the real filesystem and registry,
 * cached for a few minutes so building the "Open in" menu does not re-scan on
 * every render. No-op off Windows.
 */
export async function resolveWindowsEditorExecutableCached(
  target: EditorTarget,
  options: { env?: NodeJS.ProcessEnv; force?: boolean } = {},
): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const cached = windowsExecutableCache.get(target);
  if (!options.force && cached && Date.now() - cached.readAt < WINDOWS_EXECUTABLE_TTL_MS) {
    return cached.value;
  }
  const registryApps = await readWindowsRegistryAppsCached(options.force === true);
  const value = resolveWindowsEditorExecutable(target, {
    env: options.env ?? process.env,
    pathExists: (candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    },
    listDir: (dir) => {
      try {
        return fs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    registryApps,
  });
  windowsExecutableCache.set(target, { value, readAt: Date.now() });
  return value;
}

export const _testing = {
  resolveWindowsEditorExecutable,
  parseRegistryUninstallOutput,
  windowsEditorSpec,
  findRegistryAppForSpec,
  trustedRegCommand,
};

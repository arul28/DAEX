/**
 * Lazy setup for one managed code copy (a borrowed runner's work copy, a
 * folder copy, ...), after the source overlay has put the caller's code there.
 *
 * It reuses the trusted lane environment pipeline (`laneEnvironmentService`)
 * with the same runnable lane template merge rules as a lane created on this
 * computer, but never asks for a Lane row: the copy gets a synthetic lane
 * identity (its `remote-work-…` id, display name and branch) used only for
 * progress, queueing and the `LANE_*` variables.
 *
 * Setup runs once per workspace and setup input fingerprint (trusted template
 * and merged setup config, dependency manifests/workspace config/lockfiles,
 * OS, architecture and toolchain). Concurrent ensure calls for the same
 * workspace and fingerprint join one run. A failed run is not reused: the next
 * call retries. Reuse after completion rechecks that the dependency folders
 * still exist, so a deleted or partial `node_modules` triggers a new run
 * instead of being silently skipped. On a snapshot-born Cloud computer, warm
 * dependencies are cloned copy-on-write from the primary checkout (never
 * shared or moved) and a disk without CoW copies falls back to a normal install.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  LaneEnvInitConfig,
  LaneEnvInitProgress,
  LaneOverlayOverrides,
  LaneOverlayPolicy,
  LaneSummary,
  LaneTemplate,
} from "../../../shared/types";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { isCredentialKey } from "../../../shared/credentialKeys";
import { hasUnreadable, readableLaneTemplate, runnableLaneTemplate } from "../../../shared/readableLaneTemplate";
import { matchLaneOverlayPolicies } from "../config/laneOverlayMatcher";
import { mergeLaneEnvInitConfig, mergeLaneOverrides } from "../lanes/laneEnvInitMerge";
import { installedDepRoot, mayInstallNodePackages } from "../lanes/hotSpareFs";
import { resolveSetupScriptConfig } from "../lanes/setupScriptConfig";
import { npmWorkspaceMembers, snapshotDependencies } from "../projects/snapshotDependencies";
import { laneSetupPrimaryPaths, materializePrimaryPaths, readCloudSnapshotEnv } from "../projects/cloudPartialClone";
import { canPreSeedSnapshotWithoutInstall, type createLaneEnvironmentService } from "../lanes/laneEnvironmentService";
import type { createLaneTemplateService } from "../lanes/laneTemplateService";
import { resolvePathWithinRoot, writeTextAtomic } from "../shared/utils";
import { pathComparisonKey } from "../shared/pathCompare";
import type { Logger } from "../logging/logger";

/** Lockfiles and manifests whose bytes decide whether dependency installs can be reused. */
const SETUP_INPUT_FILE_NAMES = [
  // JS / TS
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "pnpm-workspace.yml",
  "yarn.lock", ".yarnrc", ".yarnrc.yml", ".npmrc", "bun.lock", "bun.lockb", "deno.json", "deno.jsonc", "deno.lock",
  "lerna.json", "nx.json", "turbo.json", "rush.json",
  // Python
  "pyproject.toml", "requirements.txt", "requirements-dev.txt", "requirements-test.txt", "Pipfile", "Pipfile.lock",
  "poetry.lock", "uv.lock", "setup.py", "setup.cfg",
  // Rust / Go / Ruby / Swift / Apple
  "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml",
  "go.mod", "go.sum", "go.work", "go.work.sum",
  "Gemfile", "Gemfile.lock", ".ruby-version",
  "Podfile", "Podfile.lock", "Package.resolved", "Cartfile.resolved",
  // Java / Kotlin / .NET / PHP / Elixir / Dart
  "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties",
  "gradle/wrapper/gradle-wrapper.properties",
  "pom.xml", ".mvn/wrapper/maven-wrapper.properties",
  "global.json", "Directory.Build.props", "Directory.Packages.props",
  "composer.json", "composer.lock", "mix.exs", "mix.lock", "pubspec.yaml", "pubspec.lock",
  // Toolchain pins / workspace configuration
  ".nvmrc", ".node-version", ".tool-versions", "mise.toml", ".python-version", ".java-version",
] as const;

/** Tools whose versions change what an install produces. */
const TOOLCHAIN_COMMANDS = new Set([
  "node", "npm", "pnpm", "yarn", "bun", "deno", "python", "python3", "pip", "pip3", "uv", "poetry",
  "ruby", "bundle", "cargo", "rustc", "go", "java", "gradle", "mvn", "dotnet", "swift", "xcodebuild",
  "php", "composer", "mix", "dart", "flutter", "pod", "make", "cmake", "docker",
]);

const SAFE_LANE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const STATE_VERSION = 1;

type LaneEnvironmentService = Pick<
  ReturnType<typeof createLaneEnvironmentService>,
  "initLaneEnvironment" | "getProgress" | "resolveEnvInitConfig" | "onEvent"
> & Partial<Pick<ReturnType<typeof createLaneEnvironmentService>, "abortLaneEnvironment">>;

type LaneTemplateService = Pick<
  ReturnType<typeof createLaneTemplateService>,
  "getTemplate" | "resolveTemplateAsEnvInit" | "getDefaultTemplateId"
>;

type ProjectConfigService = {
  getEffective: () => {
    laneEnvInit?: LaneEnvInitConfig;
    laneOverlayPolicies?: LaneOverlayPolicy[];
  };
};

export type WorkspaceSetupDependencies = {
  /** The project checkout the managed copy belongs to (sources of env files / copy paths, warm snapshot). */
  projectRoot: string;
  /** Project `.ade` directory where setup records live; defaults to `projectRoot/.ade`. */
  adeDir?: string;
  logger: Logger;
  laneEnvironmentService: LaneEnvironmentService;
  laneTemplateService?: LaneTemplateService | null;
  projectConfigService?: ProjectConfigService | null;
  /** Where setup state files are kept; defaults to `<adeDir>/workspace-setup`. */
  stateDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override the toolchain signature (tests / hosts that know their toolchain). */
  toolchainFingerprint?: (commands: readonly string[]) => string | Promise<string>;
  /** Override the OS/architecture/toolchain input (tests). */
  systemFingerprint?: () => string | Promise<string>;
  now?: () => number;
};

export type WorkspaceSetupRequest = {
  /** The managed copy to set up. */
  copyPath: string;
  /** Progress/queue identity. Defaults to the work-copy id derived from `owner`. */
  laneId?: string | null;
  /** Calling chat owner; used only to derive the canonical `remote-work-…` lane id when `laneId` is absent. */
  owner?: string | null;
  /** Display name for `LANE_NAME` and overlay policy matching. */
  name?: string | null;
  /** Branch label for `LANE_BRANCH` and overlay policy matching. */
  branchRef?: string | null;
  /**
   * Trusted setup key: a lane template id, `""` for the project's lane
   * environment config alone, or `"default"` for the project's default template
   * (or project config when there is none). Same value as a Cloud lane launch's
   * setup key.
   */
  setupKey?: string | null;
  /** Alias for `setupKey` (chat launch args call it `templateId`). */
  templateId?: string | null;
  /** Extra trusted overlay overrides from the caller. */
  overrides?: LaneOverlayOverrides | null;
};

export type WorkspaceSetupOptions = {
  /** `await` (default) settles after every step, background ones included; `detach` at the blocking boundary. */
  background?: "await" | "detach";
  /** Ignore a completed record for this fingerprint and run the pipeline again. */
  force?: boolean;
  /** Stop waiting / refuse to start when aborted. */
  signal?: AbortSignal;
  /** Caller's last-moment check, evaluated inside the lane queue before any step starts. */
  precondition?: () => Promise<boolean>;
};

export type WorkspaceSetupState = "completed" | "failed" | "running";

export type WorkspaceSetupResult = {
  laneId: string;
  copyPath: string;
  setupKey: string;
  templateId: string | null;
  templateName: string | null;
  fingerprint: string;
  state: WorkspaceSetupState;
  /** True when a completed setup for this fingerprint and existing dependencies was reused. */
  reused: boolean;
  progress: LaneEnvInitProgress;
  error: string | null;
  dependencyRoots: string[];
  startedAt: string;
  completedAt: string | null;
};

export type WorkspaceSetupStatus = {
  laneId: string;
  copyPath: string | null;
  progress: LaneEnvInitProgress | null;
  record: PersistedWorkspaceSetupRecord | null;
};

type PersistedWorkspaceSetupRecord = {
  version: 1;
  laneId: string;
  copyPath: string;
  /** Directory identity so a copy deleted and recreated at the same path is never mistaken for the completed one. */
  copyIdentity: string;
  setupKey: string;
  templateId: string | null;
  templateName: string | null;
  fingerprint: string;
  status: "completed" | "failed";
  snapshotGroups?: string[];
  error: string | null;
  dependencyRoots: string[];
  startedAt: string;
  completedAt: string;
};

function copyIdentityOf(copyPath: string): string | null {
  try {
    const stat = fs.statSync(copyPath, { bigint: true });
    if (!stat.isDirectory()) return null;
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs ?? stat.ctimeMs}`;
  } catch {
    return null;
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().filter((key) => source[key] !== undefined).map((key) => [key, stableValue(source[key])]));
  }
  return value;
}

function sha256(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizeRelativeDir(value: string | undefined | null): string | null {
  const raw = typeof value === "string" ? value.trim().replace(/\\/g, "/") : "";
  if (!raw || raw === "." || raw === "./") return "";
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\0") || raw.includes(":")) return null;
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

function toolchainTokensFromConfig(config: LaneEnvInitConfig | undefined, platform: NodeJS.Platform): string[] {
  const tokens = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim().replace(/^["']|["']$/g, "");
    if (!trimmed) return;
    const base = path.basename(trimmed.replace(/\\/g, "/")).toLowerCase().replace(/\.(?:cmd|exe|bat)$/i, "");
    if (TOOLCHAIN_COMMANDS.has(base)) tokens.add(base);
  };
  for (const dep of config?.dependencies ?? []) {
    if (Array.isArray(dep?.command) && dep.command.length > 0) add(dep.command[0]);
  }
  const resolved = resolveSetupScriptConfig(config?.setupScript, platform);
  for (const step of resolved?.steps ?? []) {
    for (const command of step.commands) {
      const match = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(command);
      add(match?.[1] ?? match?.[2] ?? match?.[3]);
    }
  }
  return [...tokens].sort();
}

function defaultToolchainFingerprint(commands: readonly string[], platform: NodeJS.Platform): string {
  const parts = [`node:${process.versions.node}:${process.versions.modules ?? ""}`];
  for (const command of commands) {
    const probe = spawnSync(command, ["--version"], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
      shell: platform === "win32",
    });
    const output = `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`.trim().split(/\r?\n/)[0]?.trim().slice(0, 160) ?? "";
    parts.push(`${command}:${probe.error ? "missing" : output || "present"}`);
  }
  return parts.join("\n");
}

/** The input fingerprint for one copy + trusted setup configuration. */
export async function computeWorkspaceSetupFingerprint(args: {
  copyPath: string;
  config: LaneEnvInitConfig | undefined;
  overrides?: LaneOverlayOverrides | null;
  setupKey: string;
  templateId?: string | null;
  templateName?: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  systemFingerprint?: string;
  toolchainFingerprint?: string;
}): Promise<string> {
  const platform = args.platform ?? process.platform;
  const arch = args.arch ?? process.arch;
  const inputs: string[] = [];

  // Every dependency cwd and its ancestors can carry a manifest/lockfile/workspace config.
  const dirs = new Set<string>([""]);
  for (const dep of args.config?.dependencies ?? []) {
    const dir = normalizeRelativeDir(dep?.cwd);
    if (dir === null) continue;
    let current = dir;
    for (;;) {
      dirs.add(current);
      if (!current) break;
      const parent = path.posix.dirname(current);
      current = parent === "." ? "" : parent;
    }
  }
  for (const member of setupWorkspaceMembers(args.copyPath, args.config, platform) ?? []) {
    dirs.add(member);
    inputs.push("workspace:" + JSON.stringify(member));
  }
  const fileNames = [...new Set<string>([...SETUP_INPUT_FILE_NAMES, "binding.gyp", "pnpm-workspace.yaml", "pnpm-workspace.yml"])];
  for (const dir of [...dirs].sort()) {
    for (const name of fileNames) {
      const relative = dir ? `${dir}/${name}` : name;
      let absolute: string;
      try {
        absolute = resolvePathWithinRoot(args.copyPath, relative, { allowMissing: true });
      } catch {
        continue;
      }
      try {
        const stat = fs.statSync(absolute);
        if (!stat.isFile()) continue;
        const content = stat.size <= 16 * 1024 * 1024 ? fs.readFileSync(absolute) : null;
        inputs.push(`file:${relative}:${stat.size}:${content ? sha256(content) : `large:${Math.trunc(stat.mtimeMs)}`}`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          console.warn("[workspace_setup] failed to read setup fingerprint input", relative, code ?? (error instanceof Error ? error.message : String(error)));
        }
      }
    }
  }

  inputs.push(`setupKey:${args.setupKey}`);
  inputs.push(`templateId:${args.templateId ?? ""}`);
  inputs.push(`templateName:${args.templateName ?? ""}`);
  inputs.push(`config:${JSON.stringify(stableValue(args.config ?? {}))}`);
  inputs.push(`overrides:${JSON.stringify(stableValue(args.overrides ?? {}))}`);
  inputs.push(`platform:${platform}`);
  inputs.push(`arch:${arch}`);
  inputs.push(`node:${process.versions.node}:${process.versions.modules ?? ""}`);
  inputs.push(`system:${args.systemFingerprint ?? `${os.type()}:${os.release()}`}`);
  inputs.push(`toolchain:${args.toolchainFingerprint ?? ""}`);
  return sha256(inputs.join("\n"));
}

/**
 * Dependency folders whose continued existence can be verified from the
 * trusted setup config: every node package manager install cwd and copyPaths
 * that copy a node_modules folder.
 */
export function expectedDependencyRoots(config: LaneEnvInitConfig | undefined, platform: NodeJS.Platform = process.platform): string[] {
  const roots = new Set<string>();
  for (const dep of config?.dependencies ?? []) {
    if (!Array.isArray(dep?.command) || !dep.command.every((part) => typeof part === "string")) continue;
    if (!mayInstallNodePackages(dep.command)) continue;
    const root = installedDepRoot(dep.cwd);
    if (root) roots.add(root);
  }
  for (const copy of config?.copyPaths ?? []) {
    const dest = normalizeRelativeDir(copy?.dest ?? copy?.source);
    if (dest && path.posix.basename(dest) === "node_modules") roots.add(dest);
  }
  const resolved = resolveSetupScriptConfig(config?.setupScript, platform);
  for (const step of resolved?.steps ?? []) {
    for (const command of step.commands) {
      if (mayInstallNodePackages([command])) roots.add("node_modules");
    }
  }
  return [...roots].sort();
}

function setupWorkspaceMembers(copyPath: string, config: LaneEnvInitConfig | undefined, platform: NodeJS.Platform = process.platform): string[] | null {
  const members = new Set<string>();
  for (const root of expectedDependencyRoots(config, platform)) {
    const dir = path.posix.dirname(root);
    const base = path.join(copyPath, dir);
    if (dir !== "." && !isAtOwnPlace(copyPath, base)) return null;
    const resolved = npmWorkspaceMembers(base);
    if (!resolved) return null;
    for (const member of resolved) members.add(path.posix.join(dir, member));
  }
  return [...members].sort();
}

// A member in the fingerprint with no recorded install was fully hoisted.
// Even a dangling link there changes what a fresh install would see.
function workspaceLayoutMatches(copyPath: string, config: LaneEnvInitConfig | undefined, roots: string[], platform: NodeJS.Platform = process.platform): boolean {
  const members = setupWorkspaceMembers(copyPath, config, platform);
  if (!members) return false;
  try {
    return members.every((member) => {
      const nested = member + "/node_modules";
      return roots.includes(nested) || !fs.lstatSync(path.join(copyPath, nested), { throwIfNoEntry: false });
    });
  } catch {
    return false;
  }
}

function dependencyRootPresent(copyPath: string, root: string): boolean {
  try {
    if (!isAtOwnPlace(copyPath, path.join(copyPath, root))) return false;
    const resolved = resolvePathWithinRoot(copyPath, root, { allowMissing: false });
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return fs.readdirSync(resolved).length > 0;
  } catch {
    return false;
  }
}

function dependenciesPresent(copyPath: string, roots: readonly string[]): boolean {
  return roots.every((root) => dependencyRootPresent(copyPath, root));
}

function isDirectoryAt(copyPath: string): boolean {
  try {
    return fs.statSync(copyPath).isDirectory();
  } catch {
    return false;
  }
}

function setEnvVars(vars: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(vars).filter(([key, value]) => value.trim() || !isCredentialKey(key)));
}

function failedStepError(progress: LaneEnvInitProgress): string {
  return progress.steps.find((step) => step.status === "failed")?.error
    ?? (progress.backgroundStatus === "failed" ? "A background setup step failed." : "Setup failed.");
}

function templateEnvInit(template: LaneTemplate, service: LaneTemplateService | null | undefined): LaneEnvInitConfig {
  if (service) return service.resolveTemplateAsEnvInit(template);
  const { envFiles, docker, dependencies, mountPoints, copyPaths, setupScript } = runnableLaneTemplate(template).template;
  return { envFiles, docker, dependencies, mountPoints, copyPaths, setupScript };
}

function syntheticLane(args: { laneId: string; copyPath: string; name: string; branchRef: string }): LaneSummary {
  return {
    id: args.laneId,
    name: args.name,
    laneType: "worktree",
    baseRef: args.branchRef,
    branchRef: args.branchRef,
    worktreePath: args.copyPath,
    isEditProtected: false,
    status: { dirty: false, ahead: 0, behind: 0, remoteBehind: -1, rebaseInProgress: false },
    color: null,
    icon: null,
    tags: [],
    // A managed copy is not a brand-new lane row: never record its setup files as lane edits.
    createdAt: new Date(0).toISOString(),
  };
}

type ResolvedSetup = {
  lane: LaneSummary;
  setupKey: string;
  templateId: string | null;
  templateName: string | null;
  config: LaneEnvInitConfig | undefined;
  overrides: LaneOverlayOverrides;
  unreadableParts: string[];
};

type WorkspaceEntry = {
  key: string;
  fingerprint: string;
  laneId: string;
  copyPath: string;
  setupKey: string;
  templateId: string | null;
  templateName: string | null;
  dependencyRoots: string[];
  result: Promise<WorkspaceSetupResult>;
  detached: Promise<LaneEnvInitProgress>;
  markDetached: (progress: LaneEnvInitProgress) => void;
  progress: () => LaneEnvInitProgress | null;
};

export type WorkspaceSetupService = ReturnType<typeof createWorkspaceSetupService>;

export function createWorkspaceSetupService(deps: WorkspaceSetupDependencies) {
  const { logger, laneEnvironmentService } = deps;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const now = deps.now ?? (() => Date.now());
  const stateDir = deps.stateDir ?? path.join(deps.adeDir ?? path.join(deps.projectRoot, ".ade"), "workspace-setup");
  const toolchainCache = new Map<string, string>();
  const queues = new Map<string, { tail: Promise<void>; entries: Map<string, WorkspaceEntry> }>();

  const laneIdOf = (request: WorkspaceSetupRequest): string => {
    const explicit = typeof request.laneId === "string" ? request.laneId.trim() : "";
    if (explicit) {
      if (!SAFE_LANE_ID.test(explicit)) throw new Error("The workspace setup lane id is not valid.");
      return explicit;
    }
    const owner = typeof request.owner === "string" ? request.owner.trim() : "";
    if (!owner) throw new Error("Workspace setup needs the copy's laneId or its owner.");
    const id = `remote-work-${sha256(owner).slice(0, 12)}`;
    if (!SAFE_LANE_ID.test(id)) throw new Error("The workspace setup lane id is not valid.");
    return id;
  };

  const recordPathFor = (laneId: string, copyPath: string): string => {
    const copy = sha256(pathComparisonKey(path.resolve(copyPath))).slice(0, 20);
    return path.join(stateDir, `${laneId}-${copy}.json`);
  };

  const readRecord = (laneId: string, copyPath: string): PersistedWorkspaceSetupRecord | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(recordPathFor(laneId, copyPath), "utf8")) as Partial<PersistedWorkspaceSetupRecord>;
      if (parsed.version !== STATE_VERSION || typeof parsed.fingerprint !== "string" || typeof parsed.copyPath !== "string") return null;
      if (parsed.laneId !== laneId || typeof parsed.completedAt !== "string" || typeof parsed.startedAt !== "string") return null;
      if (parsed.snapshotGroups !== undefined && (!Array.isArray(parsed.snapshotGroups)
        || !parsed.snapshotGroups.every((name) => typeof name === "string"))) return null;
      if (parsed.status !== "completed" && parsed.status !== "failed") return null;
      return {
        version: 1,
        laneId,
        copyPath: parsed.copyPath,
        copyIdentity: typeof parsed.copyIdentity === "string" ? parsed.copyIdentity : "",
        setupKey: typeof parsed.setupKey === "string" ? parsed.setupKey : "",
        templateId: typeof parsed.templateId === "string" ? parsed.templateId : null,
        templateName: typeof parsed.templateName === "string" ? parsed.templateName : null,
        fingerprint: parsed.fingerprint,
        status: parsed.status,
        snapshotGroups: parsed.snapshotGroups,
        error: typeof parsed.error === "string" ? parsed.error : null,
        dependencyRoots: Array.isArray(parsed.dependencyRoots)
          ? parsed.dependencyRoots.filter((entry): entry is string => typeof entry === "string")
          : [],
        startedAt: parsed.startedAt,
        completedAt: parsed.completedAt,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        logger.warn("workspace_setup.record_unreadable", { laneId, error: error instanceof Error ? error.message : String(error) });
      }
      return null;
    }
  };

  const writeRecord = (record: PersistedWorkspaceSetupRecord): void => {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      writeTextAtomic(recordPathFor(record.laneId, record.copyPath), `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      logger.warn("workspace_setup.record_write_failed", { laneId: record.laneId, error: error instanceof Error ? error.message : String(error) });
    }
  };

  const systemFingerprint = async (): Promise<string> =>
    deps.systemFingerprint ? await deps.systemFingerprint() : `${platform}:${arch}:${os.type()}:${os.release()}`;

  const toolchainFingerprint = async (config: LaneEnvInitConfig | undefined): Promise<string> => {
    const tokens = toolchainTokensFromConfig(config, platform);
    const cacheKey = `${platform}:${tokens.join(",")}`;
    if (deps.toolchainFingerprint) return await deps.toolchainFingerprint(tokens);
    let cached = toolchainCache.get(cacheKey);
    if (cached === undefined) {
      cached = defaultToolchainFingerprint(tokens, platform);
      toolchainCache.set(cacheKey, cached);
    }
    return cached;
  };

  const resolveSetup = (request: WorkspaceSetupRequest, lane: LaneSummary): ResolvedSetup => {
    const effective = deps.projectConfigService?.getEffective() ?? {};
    const overlay = matchLaneOverlayPolicies(lane, effective.laneOverlayPolicies ?? []);
    const overrides = mergeLaneOverrides(overlay, request.overrides ?? {});
    const contextConfig = laneEnvironmentService.resolveEnvInitConfig?.(effective.laneEnvInit, overrides)
      ?? mergeLaneEnvInitConfig(effective.laneEnvInit, overrides.envInit);
    const rawKey = (request.setupKey ?? request.templateId ?? "").trim();
    const setupKey = rawKey;
    let templateId: string | null = null;
    let saved: LaneTemplate | null = null;
    if (rawKey === "" ) {
      templateId = null;
    } else if (rawKey === "default") {
      const exact = deps.laneTemplateService?.getTemplate("default") ?? null;
      if (exact) {
        saved = exact;
        templateId = exact.id;
      } else {
        templateId = deps.laneTemplateService?.getDefaultTemplateId() ?? null;
        if (templateId) saved = deps.laneTemplateService?.getTemplate(templateId) ?? null;
      }
    } else {
      templateId = rawKey;
      if (!deps.laneTemplateService) throw new Error("Lane template service not available.");
      saved = deps.laneTemplateService.getTemplate(templateId);
      if (!saved) throw new Error(`Template not found: ${templateId}`);
    }
    if (templateId && !saved && deps.laneTemplateService) {
      // A default template id can disappear between the two reads.
      saved = deps.laneTemplateService.getTemplate(templateId);
      if (!saved) throw new Error(`Template not found: ${templateId}`);
    }
    if (!saved) {
      return {
        lane,
        setupKey,
        templateId: null,
        templateName: null,
        config: contextConfig,
        overrides,
        unreadableParts: [],
      };
    }
    const { template, unreadable } = runnableLaneTemplate(saved);
    const templateInit = templateEnvInit(saved, deps.laneTemplateService);
    const mergedOverrides = mergeLaneOverrides(overrides, {
      ...(template.envVars ? { env: setEnvVars(template.envVars) } : {}),
      ...(!overrides.portRange && template.portRange ? { portRange: template.portRange } : {}),
      envInit: templateInit,
    });
    const mergedConfig = mergeLaneEnvInitConfig(contextConfig, templateInit) ?? templateInit;
    const unreadableParts = [...unreadable];
    // `readableLaneTemplate` can flag fields that `resolveTemplateAsEnvInit` logs too; keep the public lane wording.
    const notable = Object.entries(readableLaneTemplate(saved)).flatMap(([field, value]) => (hasUnreadable(value) ? [field] : []));
    for (const field of notable) if (!unreadableParts.includes(field)) unreadableParts.push(field);
    return {
      lane,
      setupKey,
      templateId: template.id,
      templateName: template.name?.trim() || template.id,
      config: mergedConfig,
      overrides: mergedOverrides,
      unreadableParts,
    };
  };

  const completedProgress = (record: PersistedWorkspaceSetupRecord, existing: LaneEnvInitProgress | null): LaneEnvInitProgress => {
    if (existing && existing.overallStatus === "completed" && existing.templateId === (record.templateId ?? undefined)) return existing;
    return {
      laneId: record.laneId,
      steps: [],
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      blockingDoneAt: record.completedAt,
      overallStatus: "completed",
      ...(record.templateId ? { templateId: record.templateId } : {}),
      ...(record.templateName ? { templateName: record.templateName } : {}),
    };
  };

  const makeResult = (args: {
    laneId: string;
    copyPath: string;
    setupKey: string;
    templateId: string | null;
    templateName: string | null;
    fingerprint: string;
    progress: LaneEnvInitProgress;
    dependencyRoots: readonly string[];
    reused?: boolean;
    error?: string | null;
  }): WorkspaceSetupResult => {
    const state: WorkspaceSetupState = args.progress.overallStatus === "completed"
      ? "completed"
      : args.progress.overallStatus === "pending"
        ? "running"
        : args.progress.overallStatus;
    return {
      laneId: args.laneId,
      copyPath: args.copyPath,
      setupKey: args.setupKey,
      templateId: args.templateId,
      templateName: args.templateName,
      fingerprint: args.fingerprint,
      state,
      reused: args.reused === true,
      progress: args.progress,
      error: args.error ?? (state === "failed" ? failedStepError(args.progress) : null),
      dependencyRoots: [...args.dependencyRoots],
      startedAt: args.progress.startedAt,
      completedAt: args.progress.completedAt ?? null,
    };
  };

  const waitWithSignal = <T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
    if (!signal) return work;
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Workspace setup wait was cancelled."));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason ?? new Error("Workspace setup wait was cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };

  const observe = async (entry: WorkspaceEntry, options: WorkspaceSetupOptions): Promise<WorkspaceSetupResult> => {
    if (options.background !== "detach") return await entry.result;
    const blocked = await entry.detached;
    const live = entry.progress();
    const current = live && live.startedAt === blocked.startedAt ? live : blocked;
    if (current.overallStatus === "completed" || current.overallStatus === "failed") {
      return await entry.result;
    }
    return makeResult({
      laneId: entry.laneId,
      copyPath: entry.copyPath,
      setupKey: entry.setupKey,
      templateId: entry.templateId,
      templateName: entry.templateName,
      fingerprint: entry.fingerprint,
      progress: current,
      dependencyRoots: entry.dependencyRoots,
    });
  };

  const ensureSetup = async (request: WorkspaceSetupRequest, options: WorkspaceSetupOptions = {}): Promise<WorkspaceSetupResult> => {
    const copyPath = path.resolve(request.copyPath);
    const laneId = laneIdOf(request);
    const lane = syntheticLane({
      laneId,
      copyPath,
      name: request.name?.trim() || "Workspace copy",
      branchRef: request.branchRef?.trim() || "HEAD",
    });
    const resolved = resolveSetup(request, lane);
    const fingerprint = await computeWorkspaceSetupFingerprint({
      copyPath,
      config: resolved.config,
      overrides: resolved.overrides,
      setupKey: resolved.setupKey,
      templateId: resolved.templateId,
      templateName: resolved.templateName,
      platform,
      arch,
      systemFingerprint: await systemFingerprint(),
      toolchainFingerprint: await toolchainFingerprint(resolved.config),
    });
    const dependencyRoots = expectedDependencyRoots(resolved.config, platform);
    const key = pathComparisonKey(copyPath);
    const existingQueue = queues.get(key);
    const copyIdentity = copyIdentityOf(copyPath);

    if (!options.force && !(existingQueue && existingQueue.entries.size > 0)) {
      const record = readRecord(laneId, copyPath);
      const groups = new Set(record?.snapshotGroups);
      if (record && record.status === "completed" && record.fingerprint === fingerprint
        && copyIdentity !== null && record.copyIdentity === copyIdentity
        && (!groups.size || (await snapshotDependencies(deps.projectRoot, copyPath, readCloudSnapshotEnv()?.lockfileFingerprint,
          "reuse", logger, groups))?.size === groups.size)
        && !queues.get(key)?.entries.size && copyIdentity === copyIdentityOf(copyPath)
        && workspaceLayoutMatches(copyPath, resolved.config, record.dependencyRoots, platform)
        && dependenciesPresent(copyPath, [...record.dependencyRoots, ...dependencyRoots])) {
        const progress = completedProgress(record, laneEnvironmentService.getProgress(laneId));
        return makeResult({
          laneId,
          copyPath,
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          progress,
          dependencyRoots: record.dependencyRoots,
          reused: true,
        });
      }
    }

    // A second caller can enqueue while the snapshot inputs are checked.
    let queue = queues.get(key);
    if (!queue) {
      queue = { tail: Promise.resolve(), entries: new Map() };
      queues.set(key, queue);
    }
    const existingEntry = queue.entries.get(fingerprint);
    if (existingEntry) {
      // A cancelled waiter releases only its own interest; the shared run remains for others.
      return await waitWithSignal(observe(existingEntry, options), options.signal);
    }

    const currentQueue = queue;
    let markDetached!: (progress: LaneEnvInitProgress) => void;
    const detached = new Promise<LaneEnvInitProgress>((resolve) => { markDetached = resolve; });
    let result!: WorkspaceSetupResult;
    const run = async (): Promise<WorkspaceSetupResult> => {
      const startedAt = new Date(now()).toISOString();
      const aborted = (): boolean => Boolean(options.signal?.aborted);
      let skipped = false;
      if (!isDirectoryAt(copyPath) || aborted()) {
        const progress: LaneEnvInitProgress = {
          laneId,
          steps: [],
          startedAt,
          completedAt: new Date(now()).toISOString(),
          overallStatus: "failed",
          ...(resolved.templateId ? { templateId: resolved.templateId } : {}),
          ...(resolved.templateName ? { templateName: resolved.templateName } : {}),
        };
        result = makeResult({
          laneId,
          copyPath,
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          progress,
          dependencyRoots,
          error: !isDirectoryAt(copyPath) ? "The code copy is no longer there." : "Setup was cancelled before it started.",
        });
        markDetached(progress);
        return result;
      }
      // With no install command, an existing tree prevents re-seeding. Keep
      // its verification requirement across runs on this same copy.
      const prior = canPreSeedSnapshotWithoutInstall(resolved.config, resolveSetupScriptConfig(resolved.config?.setupScript, platform))
        ? readRecord(laneId, copyPath) : null;
      const snapshotGroups = new Set(prior && prior.copyIdentity === copyIdentity ? prior.snapshotGroups : []);
      let progress: LaneEnvInitProgress;
      try {
        // On a Cloud runner the primary checkout is a lean partial clone: put
        // tracked files the trusted template's setup reads back on disk first.
        try {
          const primaryPaths = laneSetupPrimaryPaths([resolved.config], platform);
          if (primaryPaths.length) await materializePrimaryPaths(deps.projectRoot, primaryPaths, logger);
        } catch (error) {
          logger.warn("workspace_setup.primary_paths_failed", {
            laneId,
            copyPath,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        progress = await laneEnvironmentService.initLaneEnvironment(
          resolved.lane,
          resolved.config ?? {},
          resolved.overrides,
          {
            background: "await",
            ...(resolved.templateId ? { templateId: resolved.templateId } : {}),
            ...(resolved.templateName ? { templateName: resolved.templateName } : {}),
            ...(resolved.unreadableParts.length ? { unreadableParts: resolved.unreadableParts } : {}),
            snapshotSeed: "clone",
            onSnapshotGroup: (name) => snapshotGroups.add(name),
            warmDependencyFingerprint: fingerprint,
            onBlockingDone: (snapshot) => markDetached(snapshot),
            precondition: async () => {
              if (aborted() || !isDirectoryAt(copyPath)) {
                skipped = true;
                return false;
              }
              if (options.precondition && !(await options.precondition())) {
                skipped = true;
                return false;
              }
              return true;
            },
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed: LaneEnvInitProgress = {
          laneId,
          steps: [],
          startedAt,
          completedAt: new Date(now()).toISOString(),
          overallStatus: "failed",
          ...(resolved.templateId ? { templateId: resolved.templateId } : {}),
          ...(resolved.templateName ? { templateName: resolved.templateName } : {}),
        };
        logger.warn("workspace_setup.run_failed", { laneId, copyPath, error: message });
        writeRecord({
          version: 1,
          laneId,
          copyPath,
          copyIdentity: copyIdentity ?? "",
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          status: "failed",
          snapshotGroups: [...snapshotGroups],
          error: message,
          dependencyRoots,
          startedAt,
          completedAt: failed.completedAt!,
        });
        result = makeResult({
          laneId,
          copyPath,
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          progress: failed,
          dependencyRoots,
          error: message,
        });
        markDetached(failed);
        return result;
      }
      if (skipped) {
        const cancelled: LaneEnvInitProgress = {
          ...progress,
          overallStatus: "failed",
          completedAt: new Date(now()).toISOString(),
          ...(progress.steps.length === 0 ? { steps: [] } : {}),
        };
        result = makeResult({
          laneId,
          copyPath,
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          progress: cancelled,
          dependencyRoots,
          error: "Setup was cancelled before it started.",
        });
        markDetached(cancelled);
        return result;
      }
      if (progress.overallStatus === "completed") {
        for (const member of setupWorkspaceMembers(copyPath, resolved.config, platform) ?? []) {
          const nested = member + "/node_modules";
          if (!dependencyRoots.includes(nested) && dependencyRootPresent(copyPath, nested)) dependencyRoots.push(nested);
        }
        writeRecord({
          version: 1,
          laneId,
          copyPath,
          copyIdentity: copyIdentity ?? "",
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          status: "completed",
          snapshotGroups: [...snapshotGroups],
          error: null,
          dependencyRoots,
          startedAt: progress.startedAt,
          completedAt: progress.completedAt ?? new Date(now()).toISOString(),
        });
        result = makeResult({
          laneId,
          copyPath,
          setupKey: resolved.setupKey,
          templateId: resolved.templateId,
          templateName: resolved.templateName,
          fingerprint,
          progress,
          dependencyRoots,
        });
        markDetached(progress);
        return result;
      }
      const error = failedStepError(progress);
      writeRecord({
        version: 1,
        laneId,
        copyPath,
        copyIdentity: copyIdentity ?? "",
        setupKey: resolved.setupKey,
        templateId: resolved.templateId,
        templateName: resolved.templateName,
        fingerprint,
        status: "failed",
        snapshotGroups: [...snapshotGroups],
        error,
        dependencyRoots,
        startedAt: progress.startedAt,
        completedAt: progress.completedAt ?? new Date(now()).toISOString(),
      });
      result = makeResult({
        laneId,
        copyPath,
        setupKey: resolved.setupKey,
        templateId: resolved.templateId,
        templateName: resolved.templateName,
        fingerprint,
        progress,
        dependencyRoots,
        error,
      });
      markDetached(progress);
      return result;
    };

    const previous = currentQueue.tail;
    const resultPromise = previous.catch(() => undefined).then(run);
    const entry: WorkspaceEntry = {
      key,
      fingerprint,
      laneId,
      copyPath,
      setupKey: resolved.setupKey,
      templateId: resolved.templateId,
      templateName: resolved.templateName,
      dependencyRoots,
      result: resultPromise,
      detached,
      markDetached,
      progress: () => laneEnvironmentService.getProgress(laneId),
    };
    currentQueue.entries.set(fingerprint, entry);
    const tail = resultPromise.then(() => undefined, () => undefined);
    currentQueue.tail = tail;
    void tail.then(() => {
      if (currentQueue.entries.get(fingerprint) === entry) currentQueue.entries.delete(fingerprint);
      if (currentQueue.tail === tail && currentQueue.entries.size === 0) queues.delete(key);
    });
    return await waitWithSignal(observe(entry, options), options.signal);
  };

  const getStatus = (args: { laneId?: string | null; owner?: string | null; copyPath?: string | null }): WorkspaceSetupStatus => {
    const laneId = laneIdOf(args as WorkspaceSetupRequest);
    const copyPath = typeof args.copyPath === "string" && args.copyPath.trim() ? path.resolve(args.copyPath) : null;
    return {
      laneId,
      copyPath,
      progress: laneEnvironmentService.getProgress(laneId),
      record: copyPath ? readRecord(laneId, copyPath) : null,
    };
  };

  const abortSetup = (args: { laneId?: string | null; owner?: string | null; copyPath: string }): number => {
    const laneId = laneIdOf(args as WorkspaceSetupRequest);
    return laneEnvironmentService.abortLaneEnvironment?.(laneId, path.resolve(args.copyPath)) ?? 0;
  };

  /** Stop a running setup for a copy that is being released and forget its completed record. */
  const forgetSetup = (args: { laneId?: string | null; owner?: string | null; copyPath: string }): { aborted: number } => {
    const laneId = laneIdOf(args as WorkspaceSetupRequest);
    const copyPath = path.resolve(args.copyPath);
    const aborted = laneEnvironmentService.abortLaneEnvironment?.(laneId, copyPath) ?? 0;
    try {
      fs.rmSync(recordPathFor(laneId, copyPath), { force: true });
    } catch (error) {
      logger.warn("workspace_setup.record_remove_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
    }
    return { aborted };
  };

  const dispose = (): void => {
    queues.clear();
  };

  return {
    ensureSetup,
    ensureWorkspaceSetup: ensureSetup,
    getStatus,
    getWorkspaceSetupStatus: getStatus,
    abortSetup,
    abortWorkspaceSetup: abortSetup,
    forgetSetup,
    forgetWorkspaceSetup: forgetSetup,
    dispose,
  };
}

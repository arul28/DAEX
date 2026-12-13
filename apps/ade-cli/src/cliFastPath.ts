import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../desktop/src/shared/brand";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { isForeignUncPath } from "../../desktop/src/main/services/shared/utils";
import type { MobilePlan } from "../../desktop/src/shared/applePlan";
import { applePlanActionArgs, formatApplePlanText, parseApplePlanArgs } from "./cliApplePlan";
import { isCliGlobalValueFlag, looksLikeSocketPathOverride } from "./lib/cliGlobalArgs";
import {
  automaticProjectRegistrationParams,
  buildInitializeParams,
  isPlainStandaloneFolder,
  proofCallerRootArgs,
  resolveCliPathArg,
  VERSION,
} from "./lib/cliRequest";
import { JsonRpcClient } from "./lib/jsonRpcClient";
import { canDefaultRoleServeRequestedRole, normalizeAdeRuntimeRole, resolveAdeDefaultRole } from "./runtimeRoles";
import { resolveMachineAdeDir, resolveReachableMachineRuntimeSocketPath } from "./services/projects/machineLayout";
import { linkedWorktreeParentRoot, readGitDirPointer } from "./services/projects/projectRoots";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";

export type CliFastPathResult =
  | { handled: false }
  | { handled: true; stdout?: string; stderr?: string; exitCode?: number };

const VERSION_FLAGS = new Set(["--version", "-v"]);
const HELP_FLAGS = new Set(["--help", "-h"]);

/**
 * Matches `cli.ts:buildCliPlanAsTyped` for pure version queries without loading
 * the full 18+ MB CLI bundle. Returns false for any ambiguous argv (such as
 * `--help` before a version token, or a subcommand that happens to pass
 * `--version` as a flag value).
 */
export function isFastVersionArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  if (VERSION_FLAGS.has(argv[0]!)) return true;
  let sawVersionFlag = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") return sawVersionFlag;
    if (HELP_FLAGS.has(token)) return false;
    if (VERSION_FLAGS.has(token)) {
      sawVersionFlag = true;
      continue;
    }
    if (!token.startsWith("-")) {
      if (sawVersionFlag) return true;
      if (token === "version") {
        // `daex version --help` prints help in cli.ts? No, `version` returns versionOutput()
        // unless `--help` is handled first; stay conservative and fall back if `--help`/`-h` appears.
        return !argv.slice(index + 1).some((arg) => HELP_FLAGS.has(arg));
      }
      return false;
    }
    if (isCliGlobalValueFlag(token)) {
      index += 1;
    } else if (token === "--socket" && looksLikeSocketPathOverride(argv[index + 1] ?? "")) {
      index += 1;
    } else if (token === "--json" || token === "--text" || token === "--headless" || token === "--require-socket") {
      // Known boolean global flags; continue scanning.
    } else {
      // Unknown leading flag — let full cli.ts parse/report usage errors.
      return false;
    }
  }
  return sawVersionFlag;
}

/**
 * Quick pre-filter so `brainStubEntry` and `cliEntry` only enter the fast path
 * for commands it can actually answer.
 */
export function isFastPathCandidateArgv(argv: readonly string[]): boolean {
  if (isFastVersionArgv(argv)) return true;
  return argv.includes("plan") && (argv.includes("apple") || argv.includes("expo"));
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(resolved);
  } catch {
    return resolved;
  }
}

function isValidatedLaneWorktree(stopBoundary: string, parentRealRoot: string): boolean {
  const rawPointer = readGitDirPointer(stopBoundary);
  if (!rawPointer) return false;
  // Reject foreign UNC targets before touching the filesystem on Windows.
  if (isForeignUncPath(parentRealRoot, rawPointer)) return false;
  // Verify the linked worktree admin directory actually exists on disk and points back.
  let realAdminDir: string;
  try {
    realAdminDir = (fs.realpathSync.native ?? fs.realpathSync)(rawPointer);
    if (!fs.statSync(realAdminDir).isDirectory()) return false;
  } catch {
    return false;
  }
  const realWorktreesDir = safeRealpath(path.join(parentRealRoot, ".git", "worktrees"));
  if (!isPathInside(realAdminDir, realWorktreesDir) || pathsEqual(realAdminDir, realWorktreesDir)) {
    return false;
  }
  const parentRoot = linkedWorktreeParentRoot(stopBoundary);
  return Boolean(parentRoot && pathsEqual(safeRealpath(parentRoot), parentRealRoot));
}

/**
 * Resolves `targetPath` against the machine's `projects.json` registry for the
 * fast path without loading `cli.ts`.
 *
 * When `allowDescendant` is false (explicit `--project-root`), only accepts an
 * exact registered root or a validated DAEX lane worktree root — never an
 * unregistered descendant folder. When `allowDescendant` is true (implicit
 * `cwd`), rejects nested standalone repositories or nested DAEX projects
 * strictly below the matched parent.
 */
function lookupRegisteredProject(
  targetPath: string,
  adeDir: string,
  allowDescendant: boolean,
): { projectId: string; rootPath: string } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(adeDir, "projects.json"), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const entries = Array.isArray((parsed as { projects?: unknown })?.projects)
    ? (parsed as { projects: unknown[] }).projects
    : Array.isArray(parsed) ? parsed : [];
  if (!entries.length) return null;
  let realTarget: string;
  try {
    realTarget = (fs.realpathSync.native ?? fs.realpathSync)(path.resolve(targetPath));
  } catch {
    return null;
  }
  let best: { projectId: string; rootPath: string; realRoot: string } | null = null;
  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    const projectId = (item as { projectId?: unknown }).projectId;
    const rootPath = (item as { rootPath?: unknown }).rootPath;
    if (typeof projectId !== "string" || !projectId.trim() || typeof rootPath !== "string" || !path.isAbsolute(rootPath)) continue;
    const realRoot = safeRealpath(rootPath);
    if (!isPathInside(realTarget, realRoot)) continue;
    if (!best || realRoot.length > best.realRoot.length) {
      best = { projectId: projectId.trim(), rootPath, realRoot };
    }
  }
  if (!best) return null;
  if (pathsEqual(realTarget, best.realRoot)) {
    return { projectId: best.projectId, rootPath: best.rootPath };
  }
  const relSegments = path.relative(best.realRoot, realTarget).split(path.sep).filter(Boolean);
  const seg0 = relSegments[0]?.toLowerCase();
  const seg1 = relSegments[1]?.toLowerCase();
  const inLaneWorktree = relSegments.length >= 3
    && (seg0 === ".ade" || seg0 === ".daex")
    && seg1 === "worktrees";
  const stopBoundary = inLaneWorktree
    ? path.join(best.realRoot, relSegments[0]!, relSegments[1]!, relSegments[2]!)
    : best.realRoot;
  if (inLaneWorktree && !isValidatedLaneWorktree(stopBoundary, best.realRoot)) {
    return null;
  }
  // Explicit `--project-root` only matches an exact registered root or a validated lane worktree root.
  if (!allowDescendant) {
    return inLaneWorktree && relSegments.length === 3
      ? { projectId: best.projectId, rootPath: best.rootPath }
      : null;
  }
  let cursor = realTarget;
  while (!pathsEqual(cursor, stopBoundary)) {
    if (
      fs.existsSync(path.join(cursor, ".git"))
      || fs.existsSync(path.join(cursor, ".daex"))
      || fs.existsSync(path.join(cursor, ".ade"))
    ) {
      return null;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { projectId: best.projectId, rootPath: best.rootPath };
}

function resolveFastPathExpectedBuildHash(): string | null {
  const boot = (globalThis as { __daexBrainBoot?: { layerId?: unknown } }).__daexBrainBoot;
  if (typeof boot?.layerId === "string" && boot.layerId.trim()) {
    return boot.layerId.trim();
  }
  return computeRuntimeBuildHash(process.argv[1]!);
}

function formatPlainFolderRefusal(projectRoot: string): string {
  const message =
    `${projectRoot} is not a ${BRAND.NAME} project and is in no git repository, so ${BRAND.NAME} did not read it or make it a project. `
    + `Run this from a project folder (or pass --project-root <folder>), or make this folder one with \`${BRAND.CLI} projects add ${projectRoot}\`.`;
  return `daex: ${message}\nRun 'daex help'.\n`;
}

function hasAncestorProjectMarker(targetDir: string): boolean {
  let cursor = path.resolve(targetDir);
  while (true) {
    if (
      fs.existsSync(path.join(cursor, ".git"))
      || fs.existsSync(path.join(cursor, ".daex"))
      || fs.existsSync(path.join(cursor, ".ade"))
    ) {
      return true;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

/**
 * A plan read on a running brain should not initialize every provider, service
 * and command in the CLI. Only accept a known registered project (or refuse an
 * implicit plain standalone cwd with no ancestor repo/project markers and no
 * explicit endpoint) and the identical build. Leave discovery, project-id
 * selectors, repair, remote callers, all writes and --ask to runCli.
 */
async function readApplePlan(argv: string[]): Promise<CliFastPathResult> {
  const env = process.env;
  if (env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) {
    return { handled: false };
  }
  let explicitSocket: string | null = null;
  if (argv[0] === "--socket" && path.isAbsolute(argv[1] ?? "")) {
    explicitSocket = argv[1]!;
    argv = argv.slice(2);
  }
  let explicitProjectRoot: string | null = null;
  if (argv[0] === "--project-root" && typeof argv[1] === "string" && argv[1].trim()) {
    explicitProjectRoot = resolveCliPathArg(argv[1].trim());
    argv = argv.slice(2);
  }
  if (!["apple", "expo"].includes(argv[0]!) || argv[1] !== "plan") return { handled: false };
  const text = argv.at(-1) === "--text";
  const tokens = argv.slice(2, text || argv.at(-1) === "--json" ? -1 : undefined);
  if (tokens.length > 1 || tokens[0]?.startsWith("-")) return { handled: false };
  const plan = parseApplePlanArgs(tokens);
  if (plan.ask || plan.help) return { handled: false };

  const namesEndpoint = Boolean(
    explicitSocket
    || env.ADE_RPC_URL?.trim()
    || env.ADE_RPC_SOCKET_PATH?.trim(),
  );
  const endpoint = explicitSocket ?? env.ADE_RUNTIME_SOCKET_PATH?.trim();

  const adeDir = resolveMachineAdeDir(env);
  const envRoot = env.ADE_PROJECT_ROOT?.trim();
  let root: string;
  let projectRootArg: string | null = null;
  let knownProjectId: string | null = null;
  if (envRoot) {
    if (!path.isAbsolute(envRoot) || isPlainStandaloneFolder(envRoot)) return { handled: false };
    // A different --project-root changes the shell's lane and account scope.
    if (explicitProjectRoot && !pathsEqual(explicitProjectRoot, envRoot)) return { handled: false };
    const registered = lookupRegisteredProject(envRoot, adeDir, false);
    if (!env.ADE_WORKSPACE_ROOT?.trim() && !registered) return { handled: false };
    root = registered?.rootPath ?? envRoot;
    knownProjectId = registered?.projectId ?? null;
    // Preserve the caller's explicit `--project-root` (e.g. a worktree) rather than rewriting it to the parent checkout.
    projectRootArg = explicitProjectRoot;
  } else {
    const targetDir = explicitProjectRoot ?? process.cwd();
    if (!path.isAbsolute(targetDir)) return { handled: false };
    const registered = lookupRegisteredProject(targetDir, adeDir, !explicitProjectRoot);
    if (!registered) {
      // Only fast-refuse an implicit cwd that has neither a registered parent
      // nor any ancestor `.git`/`.daex`/`.ade` marker. Explicit `--project-root`
      // values (which may be a `project_<id>` selector) and nested non-Git DAEX
      // subdirectories fall back to the full CLI.
      if (!explicitProjectRoot && !namesEndpoint && !hasAncestorProjectMarker(targetDir)) {
        return { handled: true, stderr: formatPlainFolderRefusal(path.resolve(targetDir)), exitCode: 2 };
      }
      return { handled: false };
    }
    if (isPlainStandaloneFolder(targetDir)) return { handled: false };
    root = registered.rootPath;
    knownProjectId = registered.projectId;
    projectRootArg = explicitProjectRoot;
  }

  const socket = endpoint || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return { handled: false };
  const expectedBuildHash = resolveFastPathExpectedBuildHash();
  if (!expectedBuildHash) return { handled: false };
  const role = resolveAdeDefaultRole(env.ADE_DEFAULT_ROLE, "agent");
  const actionArgs = { ...proofCallerRootArgs(), domain: "ios_simulator", action: "plan", args: applePlanActionArgs(plan, projectRootArg) };
  const client = await JsonRpcClient.connect(socket);
  try {
    type InitResp = { runtimeInfo?: { defaultRole: string; version: string; buildHash: string } };
    type PlanCallResp = { structuredContent?: { result: MobilePlan }; result?: MobilePlan };
    // Always verify runtime identity BEFORE dispatching any action or registration call.
    const init = await client.request<InitResp>("ade/initialize", buildInitializeParams({ role }, "ade-rpc-stdio-proxy"));
    const info = init.runtimeInfo;
    if (
      !info
      || info.version !== VERSION
      || !info.buildHash
      || info.buildHash !== expectedBuildHash
      || !canDefaultRoleServeRequestedRole(normalizeAdeRuntimeRole(info.defaultRole), role)
    ) {
      return { handled: false };
    }
    const projectId = knownProjectId
      ?? (await client.request<{ projectId: string }>("projects.add", automaticProjectRegistrationParams(root))).projectId;
    if (!projectId) return { handled: false };
    const result = await client.request<PlanCallResp>("ade/actions/call", {
      projectId,
      name: "run_ade_action",
      arguments: actionArgs,
    });
    const value = (result.structuredContent ?? result).result;
    if (value?.intent !== plan.intent || !value.planId) return { handled: false };
    const output = text ? formatApplePlanText(value) : JSON.stringify(value, null, 2);
    return { handled: true, stdout: `${output}\n` };
  } finally {
    client.close();
  }
}

export function runCliFastPath(argv: string[]): CliFastPathResult | Promise<CliFastPathResult> {
  if (isFastVersionArgv(argv)) {
    // Same token as `cli.ts:versionOutput()` (`ade X.Y.Z\n`), kept as `ade` for updaters/bootstraps.
    return { handled: true, stdout: `${BRAND.LEGACY_CLI} ${VERSION}\n` };
  }
  if (argv.includes("plan") && (argv.includes("apple") || argv.includes("expo"))) {
    return readApplePlan(argv);
  }
  return { handled: false };
}

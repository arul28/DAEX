#!/usr/bin/env node
// Keep the same prelude as cli.ts, including delegation before any RPC.
import "./lib/nodeWarnings";
import "../../desktop/src/shared/envAliasesInit";
import { pendingCliDelegation } from "./lib/cliDelegationEntry";
import "./lib/packagedRuntimeFlag";
import { isCliMainArgv } from "./lib/cliDelegation";
import fs from "node:fs";
import path from "node:path";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { isForeignUncPath } from "../../desktop/src/main/services/shared/utils";
import { JsonRpcClient } from "./lib/jsonRpcClient";
import { automaticProjectRegistrationParams, buildInitializeParams, isPlainStandaloneFolder, proofCallerRootArgs, resolveCliPathArg, VERSION } from "./lib/cliRequest";
import { applePlanActionArgs, parseApplePlanArgs, formatApplePlanText } from "./cliApplePlan";
import { canDefaultRoleServeRequestedRole, normalizeAdeRuntimeRole, resolveAdeDefaultRole } from "./runtimeRoles";
import { resolveMachineAdeDir, resolveReachableMachineRuntimeSocketPath } from "./services/projects/machineLayout";
import { linkedWorktreeParentRoot, readGitDirPointer } from "./services/projects/projectRoots";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";
import type { MobilePlan } from "../../desktop/src/shared/applePlan";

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

/**
 * A plan read on a running brain should not initialize every provider, service
 * and command in the CLI. Only accept a known registered project and the identical
 * build. Leave discovery, repair, remote callers, all writes and --ask to runCli.
 */
async function readApplePlan(argv: string[]): Promise<string | null> {
  const env = process.env;
  if (env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) return null;
  let endpoint = env.ADE_RUNTIME_SOCKET_PATH?.trim();
  if (argv[0] === "--socket" && path.isAbsolute(argv[1] ?? "")) {
    endpoint = argv[1];
    argv = argv.slice(2);
  }
  let explicitProjectRoot: string | null = null;
  if (argv[0] === "--project-root" && typeof argv[1] === "string" && argv[1].trim()) {
    explicitProjectRoot = resolveCliPathArg(argv[1].trim());
    argv = argv.slice(2);
  }
  if (!["apple", "expo"].includes(argv[0]!) || argv[1] !== "plan") return null;
  const text = argv.at(-1) === "--text";
  const tokens = argv.slice(2, text || argv.at(-1) === "--json" ? -1 : undefined);
  if (tokens.length > 1 || tokens[0]?.startsWith("-")) return null;
  const plan = parseApplePlanArgs(tokens);
  if (plan.ask || plan.help) return null;

  const adeDir = resolveMachineAdeDir(env);
  const envRoot = env.ADE_PROJECT_ROOT?.trim();
  let root: string;
  let projectRootArg: string | null = null;
  let knownProjectId: string | null = null;
  if (envRoot) {
    if (!path.isAbsolute(envRoot) || isPlainStandaloneFolder(envRoot)) return null;
    // A different --project-root changes the shell's lane and account scope.
    if (explicitProjectRoot && !pathsEqual(explicitProjectRoot, envRoot)) return null;
    const registered = lookupRegisteredProject(envRoot, adeDir, false);
    if (!env.ADE_WORKSPACE_ROOT?.trim() && !registered) return null;
    root = registered?.rootPath ?? envRoot;
    knownProjectId = registered?.projectId ?? null;
    // Preserve the caller's explicit `--project-root` (e.g. a worktree) rather than rewriting it to the parent checkout.
    projectRootArg = explicitProjectRoot;
  } else {
    const targetDir = explicitProjectRoot ?? process.cwd();
    if (!path.isAbsolute(targetDir) || isPlainStandaloneFolder(targetDir)) return null;
    const registered = lookupRegisteredProject(targetDir, adeDir, !explicitProjectRoot);
    if (!registered) return null;
    root = registered.rootPath;
    knownProjectId = registered.projectId;
    projectRootArg = explicitProjectRoot;
  }

  const socket = endpoint || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return null;
  const expectedBuildHash = resolveFastPathExpectedBuildHash();
  if (!expectedBuildHash) return null;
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
      return null;
    }
    const projectId = knownProjectId
      ?? (await client.request<{ projectId: string }>("projects.add", automaticProjectRegistrationParams(root))).projectId;
    if (!projectId) return null;
    const result = await client.request<PlanCallResp>("ade/actions/call", {
      projectId,
      name: "run_ade_action",
      arguments: actionArgs,
    });
    const value = (result.structuredContent ?? result).result;
    if (value?.intent !== plan.intent || !value.planId) return null;
    return text ? formatApplePlanText(value) : JSON.stringify(value, null, 2);
  } finally {
    client.close();
  }
}

// Keep the full implementation in the same ship artifact, lazily evaluated.
function loadCli() {
  module.exports = require("./cli");
}
if (isCliMainArgv(process.argv[1]) && !pendingCliDelegation && process.argv.includes("plan")) {
  void readApplePlan(process.argv.slice(2)).then((output) => {
    if (output === null) loadCli();
    else process.stdout.write(output + "\n");
  }, loadCli);
} else {
  loadCli();
}

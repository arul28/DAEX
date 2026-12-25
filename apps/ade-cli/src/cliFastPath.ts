import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isAdeRuntimeNamedPipePath } from "../../desktop/src/shared/adeRuntimeIpc";
import { ADE_DIR_NAMES, projectAdeDirHoldsState } from "../../desktop/src/shared/adeDirNames";
import { BRAND } from "../../desktop/src/shared/brand";
import { quoteShellArg } from "../../desktop/src/shared/shell";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { isForeignUncPath } from "../../desktop/src/main/services/shared/utils";
import { isNetworkPath } from "../../desktop/src/main/services/apple/appleWorkspace";
import type { MobilePlan } from "../../desktop/src/shared/applePlan";
import { applePlanActionArgs, formatApplePlanText, parseApplePlanArgs } from "./cliApplePlan";
import { looksLikeSocketPathOverride } from "./lib/cliGlobalArgs";
import {
  automaticProjectRegistrationParams,
  buildInitializeParams,
  isPlainStandaloneFolder,
  proofCallerRootArgs,
  resolveCliPathArg,
  VERSION,
} from "./lib/cliRequest";
import { readMachineRuntimeInfo, runningRuntimeStatus } from "./lib/runtimeStatus";
import { CliToolError, isActionRecord, unwrapActionEnvelope, unwrapToolResult, waitThroughBrowserApproval } from "./lib/cliActionResult";
import { formatBrainStatus, omitIosPreview } from "./cliObservationFormat";
import { formatLocalCuaText, isFastPathCuaArgv, localCuaCall } from "./lib/cliCua";
import { JsonRpcClient } from "./lib/jsonRpcClient";
import { canDefaultRoleServeRequestedRole, normalizeAdeRuntimeRole, resolveAdeDefaultRole } from "./runtimeRoles";
import {
  isMachineEndpointName,
  resolveMachineAdeDir,
  resolveMachineAdeLayout,
  resolveReachableMachineRuntimeSocketPath,
} from "./services/projects/machineLayout";
import { linkedWorktreeParentRoot, readGitDirPointer } from "./services/projects/projectRoots";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";

export type CliFastPathResult =
  | { handled: false }
  | { handled: true; stdout?: string; stderr?: string; exitCode?: number };

const VERSION_FLAGS = new Set(["--version", "-v"]);
const VERSION_HARMLESS_FLAGS = new Set(["--json", "--text"]);

/**
 * Matches `cli.ts` for pure version queries without loading the ~18 MB CLI
 * bundle. Only accepts bare `--version`/`-v`/`version` plus optional `--json`,
 * `--text`, or `--socket <path>`; any other global option (such as `--role` or
 * `--timeout-ms` whose value `parseCliArgs` validates) falls through to `cli.ts`.
 */
export function isFastVersionArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  let sawVersion = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (VERSION_FLAGS.has(token) || token === "version") {
      sawVersion = true;
      continue;
    }
    if (VERSION_HARMLESS_FLAGS.has(token)) {
      continue;
    }
    if (token === "--socket") {
      const next = argv[index + 1] ?? "";
      if (looksLikeSocketPathOverride(next)) {
        index += 1;
      }
      continue;
    }
    return false;
  }
  return sawVersion;
}

/**
 * Quick pre-filter so `brainStubEntry` and `cliEntry` only enter the fast path
 * for commands it can actually answer.
 */
export function isFastPathCandidateArgv(argv: readonly string[]): boolean {
  if (isFastVersionArgv(argv)) return true;
  if (argv[0] === "runtime" && argv[1] === "status") return true;
  if (isFastPathCuaArgv(argv)) return true;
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
): { projectId: string; rootPath: string; laneWorktree?: boolean } | null {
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
    if (fs.existsSync(path.join(cursor, ".git")) || holdsNestedProjectState(cursor)) {
      return null;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { projectId: best.projectId, rootPath: best.rootPath, laneWorktree: inLaneWorktree };
}

/**
 * A `.daex`/`.ade` below a registered project marks a nested project only
 * when it holds a project's own state (its database). A repository can carry
 * a stray `.ade` folder (a tool's notes, a committed skill) in an app
 * subfolder; that folder is still the parent project's app.
 */
export function holdsNestedProjectState(folder: string): boolean {
  return ADE_DIR_NAMES.some((name) => projectAdeDirHoldsState(path.join(folder, name)));
}

/** A registered project's own root (or a validated lane worktree root) is exactly `folder`. */
export function isRegisteredProjectRoot(folder: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return lookupRegisteredProject(folder, resolveMachineAdeDir(env), false) != null;
}

/**
 * The project an app-folder plan runs in: the one this shell stands in, else
 * (a shell outside every project) the one holding the named folder. A folder
 * in another lane's worktree never picks its project: the brain judges it
 * from the shell's own project, as before.
 */
export function applePlanProjectFor(
  cwd: string,
  namedFolder: string | null,
  env: NodeJS.ProcessEnv = process.env,
): { projectId: string; rootPath: string; viaFolder: boolean } | null {
  const adeDir = resolveMachineAdeDir(env);
  const own = lookupRegisteredProject(cwd, adeDir, true);
  if (own) return { projectId: own.projectId, rootPath: own.rootPath, viaFolder: false };
  const holder = namedFolder ? lookupRegisteredProject(namedFolder, adeDir, true) : null;
  return holder && !holder.laneWorktree ? { projectId: holder.projectId, rootPath: holder.rootPath, viaFolder: true } : null;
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
    + `Run this from a project folder (or pass --project-root <folder>), or make this folder one with \`${BRAND.CLI} projects add ${quoteShellArg(projectRoot)}\`.`;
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
  let leadingProjectRoot: string | null = null;
  if (argv[0] === "--project-root" && typeof argv[1] === "string" && argv[1].trim()) {
    leadingProjectRoot = argv[1].trim();
    argv = argv.slice(2);
  }
  if (!["apple", "expo"].includes(argv[0]!) || argv[1] !== "plan") return { handled: false };
  const planArgs = argv.slice(2);
  const text = planArgs.includes("--text");
  if (text && planArgs.includes("--json")) return { handled: false };
  let plan: ReturnType<typeof parseApplePlanArgs>;
  try {
    plan = parseApplePlanArgs(planArgs);
  } catch {
    // The full CLI words the refusal (and its did-you-mean).
    return { handled: false };
  }
  if (plan.ask || plan.help || plan.laneId || plan.planId || plan.timeoutMs) return { handled: false };
  if (plan.projectRoot && leadingProjectRoot) return { handled: false };
  // `--project-root <folder>` names the app folder wherever it is typed (before
  // `apple` or after `plan`), as `applePlanFolderRoot` reads it. A folder that
  // is not there (or a project id) is the full CLI's to word.
  const namedRaw = plan.projectRoot ?? leadingProjectRoot;
  // A network folder is never read here (reading one can start an SMB sign-in).
  if (namedRaw && isNetworkPath(namedRaw)) return { handled: false };
  const namedFolder = namedRaw ? resolveCliPathArg(namedRaw) : null;
  if (namedFolder && (!path.isAbsolute(namedFolder) || !fs.existsSync(namedFolder))) return { handled: false };

  const namesEndpoint = Boolean(
    explicitSocket
    || env.ADE_RPC_URL?.trim()
    || env.ADE_RPC_SOCKET_PATH?.trim(),
  );
  const endpoint = explicitSocket ?? env.ADE_RUNTIME_SOCKET_PATH?.trim();

  const adeDir = resolveMachineAdeDir(env);
  const envRoot = env.ADE_PROJECT_ROOT?.trim();
  let root: string;
  let knownProjectId: string | null = null;
  if (envRoot) {
    if (!path.isAbsolute(envRoot) || isPlainStandaloneFolder(envRoot)) return { handled: false };
    // A different folder changes the shell's lane and account scope.
    if (namedFolder && !pathsEqual(namedFolder, envRoot)) return { handled: false };
    const registered = lookupRegisteredProject(envRoot, adeDir, false);
    if (!env.ADE_WORKSPACE_ROOT?.trim() && !registered) return { handled: false };
    root = registered?.rootPath ?? envRoot;
    knownProjectId = registered?.projectId ?? null;
  } else {
    const cwd = process.cwd();
    if (!path.isAbsolute(cwd)) return { handled: false };
    // A leading folder that is a project's own root still names the project.
    const leadingProject = leadingProjectRoot && namedFolder ? lookupRegisteredProject(namedFolder, adeDir, false) : null;
    const registered = leadingProject ?? applePlanProjectFor(cwd, namedFolder, env);
    if (!registered) {
      // Only fast-refuse an implicit cwd that has neither a registered parent
      // nor any ancestor `.git`/`.daex`/`.ade` marker. Named folders and nested
      // non-Git DAEX subdirectories fall back to the full CLI.
      if (!namedFolder && !namesEndpoint && !hasAncestorProjectMarker(cwd)) {
        return { handled: true, stderr: formatPlainFolderRefusal(path.resolve(cwd)), exitCode: 2 };
      }
      return { handled: false };
    }
    if (!namedFolder && isPlainStandaloneFolder(cwd)) return { handled: false };
    root = registered.rootPath;
    knownProjectId = registered.projectId;
  }
  // The caller's own folder goes to the brain as typed (e.g. a worktree), never rewritten to the parent checkout.
  const projectRootArg = namedFolder;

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

const WINDOWS_PIPE_CONNECT_TIMEOUT_MS = 1_000;

/**
 * Windows waits up to 30 s for a free instance of a busy pipe. The full CLI
 * bounds its own connect and words the failure, so give up early and let it.
 */
function connectWindowsPipe(pipePath: string): Promise<JsonRpcClient> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out connecting to the runtime pipe."));
    }, WINDOWS_PIPE_CONNECT_TIMEOUT_MS);
    const onError = (error: Error): void => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.off("error", onError);
      resolve(new JsonRpcClient(socket));
    });
  });
}

// Only the ordinary local success case. The full CLI owns remote
// targeting, Windows pipe diagnostics and all startup/recovery messages.
async function readRuntimeStatus(text: boolean): Promise<CliFastPathResult> {
  const env = process.env;
  if (env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) {
    return { handled: false };
  }
  const explicitSocket = env.ADE_RUNTIME_SOCKET_PATH?.trim();
  const socket = explicitSocket || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return { handled: false };
  const windows = process.platform === "win32";
  if (windows) {
    if (!isAdeRuntimeNamedPipePath(socket)) return { handled: false };
    // A brain on an older pipe name gets an `endpointNote` only cli.ts words
    // (`describeMachineEndpointName`).
    if (!explicitSocket && !isMachineEndpointName(socket, [resolveMachineAdeLayout().socketPath])) return { handled: false };
  }
  const role = resolveAdeDefaultRole(env.ADE_DEFAULT_ROLE, "agent");
  const client = windows ? await connectWindowsPipe(socket) : await JsonRpcClient.connect(socket);
  try {
    const response = await client.request("ade/initialize", buildInitializeParams({ role }, "ade-rpc-stdio-proxy"), { timeoutMs: 3000 });
    const status = runningRuntimeStatus(readMachineRuntimeInfo(response), socket);
    return { handled: true, stdout: (text ? formatBrainStatus(status) : JSON.stringify(status, null, 2)) + "\n" };
  } finally {
    client.close();
  }
}

async function runLocalCua(argv: string[]): Promise<CliFastPathResult> {
  const env = process.env;
  const lane = env.ADE_LANE_ID?.trim();
  const chat = env.ADE_CHAT_SESSION_ID?.trim();
  const root = env.ADE_PROJECT_ROOT?.trim();
  if (!lane || !chat || chat.startsWith("remote:") || !root || !path.isAbsolute(root) || !env.ADE_WORKSPACE_ROOT?.trim()
    || env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS
    || env.ADE_ACTIVITY_SESSION_ID === chat) return { handled: false };
  let explicitSocket: string | null = null;
  const cuaArgv = [...argv];
  let prefixIdx = 0;
  while (prefixIdx < cuaArgv.length && (cuaArgv[prefixIdx] === "--text" || cuaArgv[prefixIdx] === "--json")) prefixIdx += 1;
  if (cuaArgv[prefixIdx] === "--socket" && looksLikeSocketPathOverride(cuaArgv[prefixIdx + 1] ?? "") && path.isAbsolute(cuaArgv[prefixIdx + 1] ?? "")) {
    explicitSocket = cuaArgv[prefixIdx + 1]!;
    cuaArgv.splice(prefixIdx, 2);
  }
  const plan = localCuaCall(cuaArgv, lane, chat);
  const registered = plan ? lookupRegisteredProject(root, resolveMachineAdeDir(env), false) : null;
  if (!plan || !registered) return { handled: false };
  const socket = explicitSocket || env.ADE_RUNTIME_SOCKET_PATH?.trim() || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket) || (!explicitSocket && [env.ADE_RPC_URL, env.ADE_RPC_SOCKET_PATH].some(
    (endpoint) => endpoint?.trim() && endpoint.trim() !== socket,
  ))) return { handled: false };
  const hash = resolveFastPathExpectedBuildHash();
  if (!hash) return { handled: false };
  const role = resolveAdeDefaultRole(env.ADE_DEFAULT_ROLE, "agent");
  const client = await JsonRpcClient.connect(socket);
  try {
    const init = readMachineRuntimeInfo(await client.request("ade/initialize", buildInitializeParams({ role }, "ade-rpc-stdio-proxy")));
    if (init.version !== VERSION || init.buildHash !== hash || !init.defaultRole
      || !canDefaultRoleServeRequestedRole(normalizeAdeRuntimeRole(init.defaultRole), role)) return { handled: false };
    const projectId = registered.projectId
      || (await client.request<{ projectId: string }>("projects.add", automaticProjectRegistrationParams(root))).projectId;
    if (!projectId) return { handled: false };
    const run = async (args: unknown, timeoutMs: number) => unwrapActionEnvelope(unwrapToolResult(
      await client.request("ade/actions/call", { projectId, name: "run_ade_action", arguments: args }, { timeoutMs }),
    ));
    // Never assume this chat's chosen device is local.
    if (plan.kind) {
      const selection = await run({ domain: "chat", action: "getDeviceSources", args: {} }, 4000);
      if (!isActionRecord(selection) || !isActionRecord(selection.sources) || selection.sources[plan.kind]) return { handled: false };
    }
    // After dispatch even a closed socket may mean a delivered tap. Do
    // not let either entrypoint fall back and issue the same action again.
    try {
      const result = await waitThroughBrowserApproval(() => run(plan.call, 600_000));
      const output = plan.androidAsked
        ? { ok: true, ...(isActionRecord(result) ? result : {}), ...plan.androidAsked }
        : result;
      const failed = plan.failOnOkFalse === true && isActionRecord(result)
        && (result.ok === false || (plan.call.action === "settle" && result.settled === false));
      const stdout = plan.text
        ? formatLocalCuaText(plan, output)
        : JSON.stringify(output, plan.kind === "ios" ? omitIosPreview : undefined, 2) + "\n";
      return { handled: true, stdout, exitCode: failed ? 1 : 0 };
    } catch (error) {
      const detail = error instanceof CliToolError && error.details !== undefined ? JSON.stringify(error.details, null, 2) + "\n" : "";
      return { handled: true, stderr: "daex: " + (error instanceof Error ? error.message : String(error)) + "\n" + detail, exitCode: 1 };
    }
  } finally {
    client.close();
  }
}

export function runCliFastPath(argv: string[]): CliFastPathResult | Promise<CliFastPathResult> {
  if (isFastVersionArgv(argv)) {
    // Same token as `cli.ts:versionOutput()` (`ade X.Y.Z\n`), kept as `ade` for updaters/bootstraps.
    return { handled: true, stdout: `${BRAND.LEGACY_CLI} ${VERSION}\n` };
  }
  if (argv[0] === "runtime" && argv[1] === "status" && (argv.length === 2 || (argv.length === 3 && (argv[2] === "--json" || argv[2] === "--text")))) {
    return readRuntimeStatus(argv[2] === "--text");
  }
  if (argv.includes("plan") && (argv.includes("apple") || argv.includes("expo"))) {
    return readApplePlan(argv);
  }
  return isFastPathCandidateArgv(argv) ? runLocalCua(argv) : { handled: false };
}

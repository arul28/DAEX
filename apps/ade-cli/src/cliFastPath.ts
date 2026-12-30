import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../desktop/src/shared/brand";
import { quoteShellArg } from "../../desktop/src/shared/shell";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { isForeignUncPath } from "../../desktop/src/main/services/shared/utils";
import { isNetworkPath } from "../../desktop/src/main/services/apple/appleWorkspace";
import type { MobilePlan } from "../../desktop/src/shared/applePlan";
import { applePlanActionArgs, formatApplePlanText, parseApplePlanArgs } from "./cliApplePlan";
import { buildLedgerCliPlan, formatLedgerCliOutput, type LedgerPlanHelpers } from "./cliLedger";
import { looksLikeSocketPathOverride, restoreNamedPipePath } from "./lib/cliGlobalArgs";
import {
  automaticProjectRegistrationParams,
  buildInitializeParams,
  isPlainStandaloneFolder,
  proofCallerRootArgs,
  resolveCliPathArg,
  VERSION,
} from "./lib/cliRequest";
import { holdsNestedProjectState, resolveRoots } from "./lib/cliRoots";
import { readMachineRuntimeInfo, runningRuntimeStatus } from "./lib/runtimeStatus";
import {
  CliToolError, COMMAND_FAILED_NEXT_ACTION, commandFailedMessage, formatTextErrorRecoveryLines, isActionRecord, unwrapActionEnvelope, unwrapToolResult,
  waitThroughBrowserApproval,
} from "./lib/cliActionResult";
import { formatBrainStatus, omitIosPreview, renderKeyValues } from "./cliObservationFormat";
import { formatLocalCuaText, isFastPathCuaArgv, localCuaCall } from "./lib/cliCua";
import { JsonRpcClient } from "./lib/jsonRpcClient";
import { canDefaultRoleServeRequestedRole, normalizeAdeRuntimeRole, resolveAdeDefaultRole } from "./runtimeRoles";
import { resolveMachineAdeDir, resolveReachableMachineRuntimeSocketPath } from "./services/projects/machineLayout";
import { readGitDirPointer, verifiedWorktreeParentRoot } from "./services/projects/projectRoots";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";

export type CliFastPathResult =
  | { handled: false }
  | { handled: true; stdout?: string; stderr?: string; exitCode?: number };

const VERSION_FLAGS = new Set(["--version", "-v"]);
const VERSION_HARMLESS_FLAGS = new Set(["--json", "--text"]);
const LEDGER_RECORD_VERBS = new Set(["record", "log", "add", "update"]);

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
    if (token.startsWith("--socket=") && token.length > "--socket=".length) continue;
    return false;
  }
  return sawVersion;
}

type LeadingFlags = {
  text: boolean;
  json: boolean;
  /** The brain `--socket` names, with a pipe path a POSIX shell broke put back together. */
  socket: string | null;
  command: string[];
};

/**
 * The output switches and one `--socket <path>` (or `--socket=<path>`) before
 * the command. Any other global flag stays in `command`, where no fast command
 * matches it.
 */
function takeLeadingFlags(argv: readonly string[]): LeadingFlags {
  const flags: LeadingFlags = { text: false, json: false, socket: null, command: [] };
  let index = 0;
  for (; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--text") flags.text = true;
    else if (token === "--json") flags.json = true;
    else {
      const inline = token.startsWith("--socket=") ? token.slice("--socket=".length) : null;
      const value = inline ?? (token === "--socket" ? argv[index + 1] ?? "" : "");
      if (flags.socket || !value || (inline === null && !looksLikeSocketPathOverride(value))) break;
      flags.socket = restoreNamedPipePath(value);
      if (inline === null) index += 1;
    }
  }
  flags.command = argv.slice(index);
  return flags;
}

/** `chat note` and `ledger record`: the two short reports an agent sends most. */
function isFastReportArgv(argv: readonly string[]): boolean {
  const [family, verb] = takeLeadingFlags(argv).command;
  return (family === "chat" && verb === "note") || (family === "ledger" && LEDGER_RECORD_VERBS.has(verb ?? ""));
}

/**
 * The local brain endpoint the full CLI would use, or null when that choice is
 * the full CLI's: a URL, a relative path, or a second endpoint in the environment.
 */
function fastPathEndpoint(env: NodeJS.ProcessEnv, explicitSocket: string | null): string | null {
  const named = (value: string | undefined): string => restoreNamedPipePath(value?.trim() ?? "");
  const socket = explicitSocket || named(env.ADE_RUNTIME_SOCKET_PATH) || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return null;
  const elsewhere = [env.ADE_RPC_URL, env.ADE_RPC_SOCKET_PATH].map(named).some((other) => other && other !== socket);
  return elsewhere && !explicitSocket ? null : socket;
}

/**
 * Runs `run` on the brain at `socket` once it proves to be this CLI's own build
 * and able to serve this role; anything else is the full CLI's to repair or word.
 * `run` decides from what point a failure is final.
 */
async function onMatchingBrain(
  socket: string,
  run: (client: JsonRpcClient) => Promise<CliFastPathResult>,
): Promise<CliFastPathResult> {
  const buildHash = resolveFastPathExpectedBuildHash();
  if (!buildHash) return { handled: false };
  const role = resolveAdeDefaultRole(process.env.ADE_DEFAULT_ROLE, "agent");
  const client = await JsonRpcClient.connect(socket);
  try {
    // Always verify runtime identity BEFORE dispatching any action or registration call.
    const info = readMachineRuntimeInfo(await client.request("ade/initialize", buildInitializeParams({ role }, "ade-rpc-stdio-proxy")));
    if (
      info.version !== VERSION
      || info.buildHash !== buildHash
      || !info.defaultRole
      || !canDefaultRoleServeRequestedRole(normalizeAdeRuntimeRole(info.defaultRole), role)
    ) return { handled: false };
    return await run(client);
  } finally {
    client.close();
  }
}

/**
 * Quick pre-filter so `brainStubEntry` and `cliEntry` only enter the fast path
 * for commands it can actually answer.
 */
export function isFastPathCandidateArgv(argv: readonly string[]): boolean {
  if (isFastVersionArgv(argv)) return true;
  if (argv[0] === "runtime" && argv[1] === "status") return true;
  if (isFastPathCuaArgv(argv) || isFastReportArgv(argv)) return true;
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
  const parentRoot = verifiedWorktreeParentRoot(stopBoundary);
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
  if (argv[0] === "--socket" || argv[0]?.startsWith("--socket=")) {
    const leading = takeLeadingFlags(argv);
    if (leading.text || leading.json) return { handled: false };
    explicitSocket = leading.socket;
    argv = leading.command;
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
  // The full CLI checks that the planner understood a named target, scheme or configuration.
  if (plan.ask || plan.targetPreference || plan.help || plan.laneId || plan.planId || plan.timeoutMs || plan.scheme || plan.configuration) return { handled: false };
  // The full CLI reads this chat's device source and checks the planner
  // acknowledged its stable key before returning any simulator steps.
  if ((plan.intent === "preview" || plan.intent === "test")
    && (env.ADE_CHAT_SESSION_ID?.trim() || env.DAEX_CHAT_SESSION_ID?.trim())) return { handled: false };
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

  const socket = explicitSocket || restoreNamedPipePath(env.ADE_RUNTIME_SOCKET_PATH?.trim() ?? "") || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return { handled: false };
  const actionArgs = { ...proofCallerRootArgs(), domain: "ios_simulator", action: "plan", args: applePlanActionArgs(plan, projectRootArg) };
  return await onMatchingBrain(socket, async (client) => {
    type PlanCallResp = { structuredContent?: { result: MobilePlan }; result?: MobilePlan };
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
    return { handled: true, stdout: `${output}\n`, exitCode: value.mode === "wait" || value.answerWait ? 3 : 0 };
  });
}

// Only the ordinary local success case. The full CLI owns remote
// targeting, Windows pipe diagnostics and all startup/recovery messages.
// Windows always goes there: a busy or silent pipe is only noticed after a wait,
// and falling back then waits again and sends a second `ade/initialize`, which
// can turn the failure the full CLI reports into a success.
async function readRuntimeStatus(text: boolean): Promise<CliFastPathResult> {
  const env = process.env;
  if (process.platform === "win32" || env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) {
    return { handled: false };
  }
  const socket = restoreNamedPipePath(env.ADE_RUNTIME_SOCKET_PATH?.trim() ?? "") || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return { handled: false };
  const role = resolveAdeDefaultRole(env.ADE_DEFAULT_ROLE, "agent");
  const client = await JsonRpcClient.connect(socket);
  try {
    const response = await client.request("ade/initialize", buildInitializeParams({ role }, "ade-rpc-stdio-proxy"), { timeoutMs: 3000 });
    const status = runningRuntimeStatus(readMachineRuntimeInfo(response), socket);
    return { handled: true, stdout: (text ? formatBrainStatus(status) : JSON.stringify(status, null, 2)) + "\n" };
  } finally {
    client.close();
  }
}

async function runLocalCua(argv: string[]): Promise<CliFastPathResult> {
  // Mac routing and its per-command overrides are resolved by the full CLI.
  if (argv.includes("--mac-app")) return { handled: false };
  const env = process.env;
  const lane = env.ADE_LANE_ID?.trim();
  const chat = env.ADE_CHAT_SESSION_ID?.trim();
  const root = env.ADE_PROJECT_ROOT?.trim();
  if (!lane || !chat || chat.startsWith("remote:") || !root || !path.isAbsolute(root) || !env.ADE_WORKSPACE_ROOT?.trim()
    || env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS
    || env.ADE_ACTIVITY_SESSION_ID === chat) return { handled: false };
  const leading = takeLeadingFlags(argv);
  // This machine's project ids are its own brain's: on a named brain the full CLI registers the project first.
  if (leading.socket) return { handled: false };
  const cuaArgv = [...(leading.text ? ["--text"] : []), ...(leading.json ? ["--json"] : []), ...leading.command];
  const plan = localCuaCall(cuaArgv, lane, chat);
  const registered = plan ? lookupRegisteredProject(root, resolveMachineAdeDir(env), false) : null;
  if (!plan || !registered) return { handled: false };
  const socket = fastPathEndpoint(env, null);
  if (!socket) return { handled: false };
  return await onMatchingBrain(socket, async (client) => {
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
      return sentButFailed(error);
    }
  });
}

/** The answer once a call with an effect was sent: final, so neither entrypoint runs the command again. */
function sentButFailed(error: unknown): CliFastPathResult {
  const detail = error instanceof CliToolError && error.details !== undefined ? JSON.stringify(error.details, null, 2) + "\n" : "";
  return { handled: true, stderr: "daex: " + (error instanceof Error ? error.message : String(error)) + "\n" + detail, exitCode: 1 };
}

/** The folders this command ran in, as the full CLI names them. Never throws (a deleted folder): that would send the report again. */
function commandRoots(): { projectRoot?: string; workspaceRoot?: string } {
  try {
    return resolveRoots({ projectRoot: null });
  } catch {
    return {};
  }
}

/** `sentButFailed` for a report, in the full CLI's words: what failed, why, and what to try. */
function reportFailed(error: unknown, report: { label: string; text: boolean; socketPath: string }): CliFastPathResult {
  const cause = error instanceof Error ? error.message : String(error);
  const [headline, details] = error instanceof CliToolError
    ? [cause, error.details]
    : [commandFailedMessage(report.label), {
      cause, mode: "runtime-socket", ...commandRoots(), socketPath: report.socketPath, nextAction: COMMAND_FAILED_NEXT_ACTION,
    }];
  const more = report.text ? formatTextErrorRecoveryLines(headline, details) : details === undefined ? [] : [JSON.stringify(details, null, 2)];
  return { handled: true, stderr: [`daex: ${headline}`, ...more, ""].join("\n"), exitCode: 1 };
}

/**
 * A report's own words with the output switches taken out, as `parseCliArgs`
 * takes them. Null when the full CLI must read them: `--text <value>` is the
 * note there, both switches at once depend on their order, and `--` fences text.
 */
function takeReportOutput(leading: LeadingFlags): { words: string[]; text: boolean } | null {
  let { text, json } = leading;
  const words: string[] = [];
  const typed = leading.command.slice(2);
  for (const [index, token] of typed.entries()) {
    if (token === "--json") json = true;
    else if (token === "--text") {
      const next = typed[index + 1];
      if (next !== undefined && !next.startsWith("-")) return null;
      text = true;
    } else if (token === "--" || /^--\S+\s/.test(token)) return null;
    else words.push(token);
  }
  return text && json ? null : { words, text };
}

/** `chat note` from a project chat on this machine. Personal and remote chats are the full CLI's. */
async function runChatNote(argv: readonly string[]): Promise<CliFastPathResult> {
  const env = process.env;
  const leading = takeLeadingFlags(argv);
  // This machine's project ids are its own brain's: on a named brain the full CLI registers the project first,
  // or refuses to pair that brain with the project this shell inherited.
  if (leading.socket) return { handled: false };
  const report = takeReportOutput(leading);
  if (!report || env.ADE_CHAT_SCOPE?.trim() === "personal" || env.ADE_CHAT_SESSION_ID?.trim().startsWith("remote:")
    || env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) return { handled: false };
  let sessionId: string | null = null;
  const once = new Set<string>();
  const note: string[] = [];
  for (let index = 0; index < report.words.length; index += 1) {
    const token = report.words[index]!;
    if (!token.startsWith("-")) {
      note.push(token);
      continue;
    }
    const [, flag, inline] = /^(--session|--session-id|--quiet-report|--alert-parent)(?:=(.*))?$/s.exec(token) ?? [];
    const kind = flag === "--session-id" ? "--session" : flag;
    if (!kind || once.has(kind)) return { handled: false };
    once.add(kind);
    if (kind !== "--session") {
      if (inline !== undefined) return { handled: false };
      continue;
    }
    sessionId = inline ?? report.words[index += 1] ?? "";
    if (!sessionId.trim() || sessionId.startsWith("-") || sessionId.startsWith("remote:")) return { handled: false };
  }
  // `chat note help` and `chat note --help` print help.
  if (note[0] === "help") return { handled: false };

  // The shell's project must be known here, and be the one its folder is in:
  // the full CLI warns about (or refuses) a shell that carries another project.
  const adeDir = resolveMachineAdeDir(env);
  const here = lookupRegisteredProject(process.cwd(), adeDir, true);
  const envRoot = env.ADE_PROJECT_ROOT?.trim();
  if (!here || (envRoot && (!path.isAbsolute(envRoot) || lookupRegisteredProject(envRoot, adeDir, false)?.projectId !== here.projectId))) {
    return { handled: false };
  }
  const socket = fastPathEndpoint(env, null);
  if (!socket) return { handled: false };
  const args = {
    note: note.join(" "),
    ...(once.has("--quiet-report") ? { quietReport: true } : {}),
    ...(once.has("--alert-parent") ? { alertParent: true } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
  return await onMatchingBrain(socket, async (client) => {
    try {
      const value = unwrapActionEnvelope(unwrapToolResult(await client.request("ade/actions/call", {
        projectId: here.projectId,
        name: "run_ade_action",
        arguments: { domain: "session", action: "setSessionStatusNote", args },
      }, { timeoutMs: 600_000 })));
      return reportAnswer(value, report.text && isActionRecord(value)
        ? renderKeyValues(`${BRAND.NAME} result`, Object.entries(value).slice(0, 24), ["link"])
        : JSON.stringify(value, null, 2));
    } catch (error) {
      return reportFailed(error, { label: "chat note", text: report.text, socketPath: socket });
    }
  });
}

function reportAnswer(value: unknown, output: string): CliFastPathResult {
  return { handled: true, stdout: `${output}\n`, exitCode: isActionRecord(value) && value.ok === false ? 1 : 0 };
}

/** The full CLI's argv readers for `buildLedgerCliPlan`, for an argv whose first word is the verb. */
const LEDGER_ARGV: Omit<LedgerPlanHelpers, "projectRoot"> = {
  firstStandalonePositional: (args) => args.shift() ?? null,
  readValue: (args, flags) => {
    const index = args.findIndex((token) => flags.some((flag) => token === flag || token.startsWith(`${flag}=`)));
    if (index < 0) return null;
    const token = args[index]!;
    if (token.includes("=")) {
      args.splice(index, 1);
      return token.slice(token.indexOf("=") + 1);
    }
    const value = args[index + 1];
    if (value === undefined) throw new Error(`${token} requires a value.`);
    args.splice(index, 2);
    return value;
  },
  readFlag: (args, flags) => {
    const index = args.findIndex((token) => flags.includes(token));
    if (index >= 0) args.splice(index, 1);
    return index >= 0;
  },
  usageError: (message) => new Error(message),
};
const LEDGER_FULL_CLI_FLAG = /^(?:--(?:machine|all-machines|role|timeout-ms|project-root|workspace-root|help|compact|pretty)(?:=|$)|-h$)/;

/** `ledger record|log|add|update`: a machine-level call, so no project is looked up. */
async function runLedgerRecord(argv: readonly string[]): Promise<CliFastPathResult> {
  const env = process.env;
  const leading = takeLeadingFlags(argv);
  const report = takeReportOutput(leading);
  const projectRoot = env.ADE_PROJECT_ROOT?.trim();
  if (!report || !projectRoot || !path.isAbsolute(projectRoot) || report.words.some((token) => LEDGER_FULL_CLI_FLAG.test(token))
    || env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) return { handled: false };
  let plan: ReturnType<typeof buildLedgerCliPlan>;
  try {
    plan = buildLedgerCliPlan([leading.command[1]!, ...report.words], { ...LEDGER_ARGV, projectRoot: path.resolve(projectRoot) });
  } catch {
    // The full CLI words the refusal.
    return { handled: false };
  }
  if (plan.kind !== "execute" || plan.formatter !== "ledger-record") return { handled: false };
  const socket = fastPathEndpoint(env, leading.socket);
  if (!socket) return { handled: false };
  const step = plan.steps[0]!;
  return await onMatchingBrain(socket, async (client) => {
    try {
      const value = await client.request(step.method, step.params, { timeoutMs: 600_000 });
      return reportAnswer(value, report.text ? formatLedgerCliOutput("ledger-record", value) : JSON.stringify(value, null, 2));
    } catch (error) {
      return reportFailed(error, { label: plan.label, text: report.text, socketPath: socket });
    }
  });
}

export function runCliFastPath(argv: string[]): CliFastPathResult | Promise<CliFastPathResult> {
  if (isFastVersionArgv(argv)) {
    // Same token as `cli.ts:versionOutput()` (`ade X.Y.Z\n`), kept as `ade` for updaters/bootstraps.
    return { handled: true, stdout: `${BRAND.LEGACY_CLI} ${VERSION}\n` };
  }
  if (argv[0] === "runtime" && argv[1] === "status" && (argv.length === 2 || (argv.length === 3 && (argv[2] === "--json" || argv[2] === "--text")))) {
    return readRuntimeStatus(argv[2] === "--text");
  }
  if (isFastReportArgv(argv)) {
    return takeLeadingFlags(argv).command[0] === "ledger" ? runLedgerRecord(argv) : runChatNote(argv);
  }
  if (argv.includes("plan") && (argv.includes("apple") || argv.includes("expo"))) {
    return readApplePlan(argv);
  }
  return isFastPathCuaArgv(argv) ? runLocalCua(argv) : { handled: false };
}

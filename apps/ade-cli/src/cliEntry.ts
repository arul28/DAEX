#!/usr/bin/env node
// Keep the same prelude as cli.ts, including delegation before any RPC.
import "./lib/nodeWarnings";
import "../../desktop/src/shared/envAliasesInit";
import { pendingCliDelegation } from "./lib/cliDelegationEntry";
import "./lib/packagedRuntimeFlag";
import { isCliMainArgv } from "./lib/cliDelegation";
import path from "node:path";
import { pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { JsonRpcClient } from "./lib/jsonRpcClient";
import { automaticProjectRegistrationParams, buildInitializeParams, isPlainStandaloneFolder, proofCallerRootArgs, VERSION } from "./lib/cliRequest";
import { applePlanActionArgs, parseApplePlanArgs, formatApplePlanText } from "./cliApplePlan";
import { canDefaultRoleServeRequestedRole, normalizeAdeRuntimeRole, resolveAdeDefaultRole } from "./runtimeRoles";
import { resolveReachableMachineRuntimeSocketPath } from "./services/projects/machineLayout";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";
import type { MobilePlan } from "../../desktop/src/shared/applePlan";

/**
 * A plan read on a running brain should not initialize every provider, service
 * and command in the CLI. Only accept a known project and the identical build.
 * Leave discovery, repair, remote callers, all writes and --ask to runCli.
 */
async function readApplePlan(argv: string[]): Promise<string | null> {
  const env = process.env;
  if (env.ADE_REMOTE_MCP_CONNECTION_ID || env.ADE_REMOTE_MCP_SCOPE || env.ADE_CLI_HEADLESS) return null;
  const root = env.ADE_PROJECT_ROOT?.trim();
  if (!root || !path.isAbsolute(root) || !env.ADE_WORKSPACE_ROOT?.trim() || isPlainStandaloneFolder(root)) return null;
  let endpoint = env.ADE_RUNTIME_SOCKET_PATH?.trim();
  if (argv[0] === "--socket" && path.isAbsolute(argv[1] ?? "")) {
    endpoint = argv[1];
    argv = argv.slice(2);
  }
  // A different --project-root changes the shell's lane and account scope.
  const projectRoot = argv[0] === "--project-root" && pathsEqual(argv[1], root) ? root : null;
  if (projectRoot) argv = argv.slice(2);
  if (!["apple", "expo"].includes(argv[0]!) || argv[1] !== "plan") return null;
  const text = argv.at(-1) === "--text";
  const tokens = argv.slice(2, text || argv.at(-1) === "--json" ? -1 : undefined);
  if (tokens.length > 1 || tokens[0]?.startsWith("-")) return null;
  const plan = parseApplePlanArgs(tokens);
  if (plan.ask || plan.help) return null;
  const socket = endpoint || resolveReachableMachineRuntimeSocketPath();
  if (!path.isAbsolute(socket)) return null;
  const role = resolveAdeDefaultRole(env.ADE_DEFAULT_ROLE, "agent");
  const client = await JsonRpcClient.connect(socket);
  try {
    const init = await client.request<{ runtimeInfo?: { defaultRole: string; version: string; buildHash: string } }>(
      "ade/initialize", buildInitializeParams({ role }, "ade-rpc-stdio-proxy"),
    );
    const info = init.runtimeInfo;
    if (!info || info.version !== VERSION || !info.buildHash || info.buildHash !== computeRuntimeBuildHash(process.argv[1]!)
      || !canDefaultRoleServeRequestedRole(normalizeAdeRuntimeRole(info.defaultRole), role)) return null;
    const { projectId } = await client.request<{ projectId: string }>("projects.add", automaticProjectRegistrationParams(root));
    if (!projectId) return null;
    const result = await client.request<{ structuredContent?: { result: MobilePlan }; result?: MobilePlan }>("ade/actions/call", {
      projectId, name: "run_ade_action",
      arguments: { ...proofCallerRootArgs(), domain: "ios_simulator", action: "plan", args: applePlanActionArgs(plan, projectRoot) },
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

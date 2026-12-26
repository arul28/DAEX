import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syntheticCallerId } from "../../../desktop/src/shared/syntheticCallerId";
import type { AdeRuntimeRole } from "../runtimeRoles";

declare const __ADE_VERSION__: string | undefined;

export const BUNDLED_VERSION =
  typeof __ADE_VERSION__ === "string" ? __ADE_VERSION__.trim() : "";
const ENV_VERSION = process.env.ADE_CLI_VERSION?.trim() ?? "";
export const VERSION =
  BUNDLED_VERSION && BUNDLED_VERSION !== "0.0.0"
    ? BUNDLED_VERSION
    : ENV_VERSION || BUNDLED_VERSION || "0.0.0";
export const PLACEHOLDER_VERSION = "0.0.0";
export const PROTOCOL_VERSION = "2025-06-18";

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

/** CLI and MCP both reserve Apple's --project for an Xcode project. */
export const MACHINE_PROJECT_ALIAS_PRIMARIES = new Set([
  "chat", "chats", "work", "new", "lane", "lanes", "link", "shell", "terminal", "files",
  "groups", "group", "drafts", "secrets", "android", "app-control",
]);

export function resolveCliPathArg(value: string): string {
  // The home the shell means by `~`: Git Bash on Windows sets HOME, which can
  // differ from the profile folder Node reads.
  const home = process.platform === "win32" ? process.env.HOME?.trim() || os.homedir() : os.homedir();
  if (value === "~") return home;
  const homeRelative = process.platform === "win32" ? /^~[\\/]/ : /^~\//;
  if (homeRelative.test(value)) return path.join(home, value.slice(2));
  return path.resolve(value);
}

/**
 * Where `ade proof` resolves relative paths from, and the root the runtime
 * authorizes the ingest against.
 *
 * `process.cwd()` alone was wrong for agents. A coordinator that runs
 * `ade proof attach` from a shell parked outside the lane worktree still
 * carries the lane's environment, and the runtime rejected the cwd the caller
 * never meant to claim — six attaches in a row failed that way while the loop
 * read the exit status of the wrong thing. The env-provided worktree is the
 * agent's real workspace, so it wins; the runtime still validates it against
 * the lane worktree it authorized, and its rejection now names both paths.
 *
 * With only `ADE_LANE_ID` there is no path to send: a lane's worktree is
 * something only the runtime can resolve. Omitting `callerRoot` so it uses that
 * authorized root *is* the env-derived answer, not a fallback to cwd.
 */
function proofCallerRoot(): { path: string | null; source: string } {
  const workspaceFromEnv = process.env.ADE_WORKSPACE_ROOT?.trim();
  if (workspaceFromEnv) {
    return { path: path.resolve(workspaceFromEnv), source: "env DAEX_WORKSPACE_ROOT" };
  }
  const laneFromEnv = process.env.ADE_LANE_ID?.trim();
  if (laneFromEnv) {
    return { path: null, source: `env DAEX_LANE_ID=${laneFromEnv} (runtime-resolved lane worktree)` };
  }
  return { path: process.cwd(), source: "cwd" };
}

/** `callerRoot` + its provenance, as the ingest tool wants them. `ade
 * mac-desktop` sends the same pair on its `run_ade_action` calls. */
export function proofCallerRootArgs() {
  const callerRoot = proofCallerRoot();
  return {
    ...(callerRoot.path ? { callerRoot: callerRoot.path } : {}),
    callerRootSource: callerRoot.source,
  };
}

/**
 * The CLI's lookup of the project it runs in. `requireRegistered`: the brain
 * answers a project a person already added (a lane or worktree folds into
 * it) and refuses any other folder (`PROJECT_NOT_REGISTERED_CODE`) instead of
 * registering it. `daex projects add` is the explicit way, with the same
 * settings as adding a project by hand. An older brain ignores the flag.
 */
export function automaticProjectRegistrationParams(rootPath: string): {
  rootPath: string;
  catalogVisibility: "system";
  registrationSource: "runtime-auto";
  withoutIcon: true;
  requireRegistered: true;
} {
  return {
    rootPath,
    catalogVisibility: "system",
    registrationSource: "runtime-auto",
    // The CLI only wants the id; an icon costs the brain a worker process.
    withoutIcon: true,
    requireRegistered: true,
  };
}

export function buildInitializeParams(
  options: { role: AdeRuntimeRole },
  clientName: string,
) {
  const envChatSessionId = asString(process.env.ADE_CHAT_SESSION_ID);
  const envRunId = asString(process.env.ADE_RUN_ID);
  const envStepId = asString(process.env.ADE_STEP_ID);
  const envAttemptId = asString(process.env.ADE_ATTEMPT_ID);
  const envOwnerId = asString(process.env.ADE_OWNER_ID);
  const envChatScope = asString(process.env.ADE_CHAT_SCOPE);
  return {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: { name: clientName, version: VERSION },
    identity: {
      callerId:
        envChatSessionId ?? envAttemptId ?? syntheticCallerId(clientName),
      role: options.role,
      // The remote MCP runner launches this CLI for an outside AI app; the
      // browser gate has to know that even when the call has no chat.
      ...(asString(process.env.ADE_REMOTE_MCP_CONNECTION_ID)
        ? { remoteMcpConnectionId: asString(process.env.ADE_REMOTE_MCP_CONNECTION_ID) }
        : {}),
      ...(envChatSessionId ? { chatSessionId: envChatSessionId } : {}),
      ...(envRunId ? { runId: envRunId } : {}),
      ...(envStepId ? { stepId: envStepId } : {}),
      ...(envAttemptId ? { attemptId: envAttemptId } : {}),
      ...(envOwnerId ? { ownerId: envOwnerId } : {}),
      ...(envChatScope === "personal" ? { chatScope: "personal" } : {}),
      computerUsePolicy: {
        mode: "auto",
        allowLocalFallback: options.role !== "external",
        retainArtifacts: true,
      },
    },
  };
}

/**
 * A folder DAEX has never used and that is in no git repository: no `.daex`,
 * no `.ade`, no `.git` here or above. A read there would register it as a
 * permanent project (a `.daex` folder the brain keeps open) for nothing.
 */
export function isPlainStandaloneFolder(root: string): boolean {
  const resolved = path.resolve(root);
  if (fs.existsSync(path.join(resolved, ".daex")) || fs.existsSync(path.join(resolved, ".ade"))) return false;
  let cursor = resolved;
  while (true) {
    if (fs.existsSync(path.join(cursor, ".git"))) return false;
    const parent = path.dirname(cursor);
    if (parent === cursor) return true;
    cursor = parent;
  }
}

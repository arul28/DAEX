/**
 * Trusted host resolution from a requesting chat / tracked agent CLI to the
 * lane that owns its borrowed DAEX Cloud runner. Only real session rows count:
 * a chat's Lead, parent chat, spawn lineage or any action argument never
 * chooses a lane. Personal and non-lane scopes (personal chats, scouts) are
 * confirmed with `null`; anything unknown fails closed.
 */

import path from "node:path";
import { isSameHomeAcrossRename, resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import {
  isChatToolType,
  isTrackedAgentCliToolType,
  type TerminalToolType,
} from "../../../shared/types/sessions";
import { pathsEqual } from "../shared/pathCompare";
import type { CloudRunnerLaneResolver } from "./cloudRunnerOwner";

export type CloudRunnerLaneScope = "project" | "personal" | "bots";

export type CloudRunnerLaneSessionRow = {
  laneId?: string | null;
  toolType?: TerminalToolType | null;
  tracked?: boolean;
};

export type CloudRunnerLaneRuntime = {
  projectRoot?: string | null;
  sessionService?: {
    get(sessionId: string): CloudRunnerLaneSessionRow | null | undefined;
  } | null;
  laneService?: {
    getSummary?(
      laneId: string,
      options?: { includeStatus?: boolean },
    ): Promise<{ id?: string } | null | undefined> | { id?: string } | null | undefined;
  } | null;
};

export type CloudRunnerChatLocation = {
  runtime: CloudRunnerLaneRuntime;
  scope: CloudRunnerLaneScope;
};

export type CloudRunnerChatLocator = (
  chatSessionId: string,
) => Promise<CloudRunnerChatLocation | null | undefined>;

let registeredChatLocator: CloudRunnerChatLocator | null = null;

/**
 * The brain registers cross-scope chat lookup (`crossScopeChats.locateChat`)
 * once it runs; a null locator leaves lookups that miss the local runtime
 * failing closed.
 */
export function setCloudRunnerChatLocator(locator: CloudRunnerChatLocator | null): () => void {
  registeredChatLocator = locator;
  return () => {
    if (registeredChatLocator === locator) registeredChatLocator = null;
  };
}

function unknownChatError(chatSessionId: string): Error {
  return new Error(`Couldn't confirm whether chat ${chatSessionId} belongs to a lane or a personal chat.`);
}

function isRunnerChatRow(row: CloudRunnerLaneSessionRow): boolean {
  return isChatToolType(row.toolType)
    || (row.tracked === true && isTrackedAgentCliToolType(row.toolType));
}

export function runnerScopeOfProjectRoot(projectRoot: string | null | undefined): CloudRunnerLaneScope {
  const root = typeof projectRoot === "string" ? projectRoot.trim() : "";
  if (!root) return "project";
  const stateRoot = path.resolve(root);
  const home = path.dirname(path.dirname(stateRoot));
  const activeHome = process.env.ADE_HOME?.trim() || resolveDefaultAdeHome(null);
  if (isSameHomeAcrossRename(home, path.resolve(activeHome))) {
    if (pathsEqual(stateRoot, path.join(home, "personal-chats", "state"))) return "personal";
    if (pathsEqual(stateRoot, path.join(home, "bots", "state"))) return "bots";
  }
  return "project";
}

function runtimeScopeOf(runtime: CloudRunnerLaneRuntime): CloudRunnerLaneScope {
  const root = typeof runtime.projectRoot === "string" ? runtime.projectRoot.trim() : "";
  if (!root) throw new Error("Couldn't confirm the workspace of this chat.");
  return runnerScopeOfProjectRoot(root);
}

async function laneIdFromRow(
  runtime: CloudRunnerLaneRuntime,
  row: CloudRunnerLaneSessionRow,
  scope: CloudRunnerLaneScope,
  chatSessionId: string,
): Promise<string | null> {
  if (!isRunnerChatRow(row)) throw unknownChatError(chatSessionId);
  // Personal chats and scouts share one synthetic internal lane in their own
  // scope; neither may ever own a lane runner or leak that internal id.
  if (scope !== "project") return null;
  const laneId = typeof row.laneId === "string" ? row.laneId.trim() : "";
  if (!laneId) throw new Error(`Couldn't confirm the lane for chat ${chatSessionId}.`);
  const laneService = runtime.laneService;
  if (laneService && typeof laneService.getSummary === "function") {
    const lane = await laneService.getSummary(laneId, { includeStatus: false });
    if (!lane || (typeof lane.id === "string" && lane.id.trim() && lane.id.trim() !== laneId)) {
      throw new Error(`Couldn't confirm the lane for chat ${chatSessionId}.`);
    }
  }
  return laneId;
}

export type CloudRunnerChatMember = {
  laneId: string | null;
  scope: CloudRunnerLaneScope;
  row: CloudRunnerLaneSessionRow;
  runtime: CloudRunnerLaneRuntime;
};

type RuntimeResolution =
  | { found: false }
  | { found: true; laneId: string | null; scope: CloudRunnerLaneScope; row: CloudRunnerLaneSessionRow; runtime: CloudRunnerLaneRuntime };

async function resolveAtRuntime(
  runtime: CloudRunnerLaneRuntime,
  chatSessionId: string,
  scope?: CloudRunnerLaneScope,
): Promise<RuntimeResolution> {
  const row = runtime.sessionService?.get(chatSessionId);
  if (!row) return { found: false };
  const resolvedScope = scope ?? runtimeScopeOf(runtime);
  return {
    found: true,
    laneId: await laneIdFromRow(runtime, row, resolvedScope, chatSessionId),
    scope: resolvedScope,
    row,
    runtime,
  };
}

/**
 * Resolves one trusted chat / tracked agent CLI / side chat to its real lane
 * membership details (including the session row for kind). Null when no local
 * or registered chat location holds it; personal/scout chats return
 * `laneId: null` and callers must skip borrowed-runner membership for them.
 */
export async function resolveCloudRunnerChatMember(
  options: {
    runtime?: CloudRunnerLaneRuntime | (() => CloudRunnerLaneRuntime | null | undefined) | null;
    locateChat?: CloudRunnerChatLocator | null;
  },
  chatSessionId: string,
): Promise<CloudRunnerChatMember | null> {
  const id = typeof chatSessionId === "string" ? chatSessionId.trim() : "";
  if (!id) return null;
  const runtime = typeof options.runtime === "function" ? options.runtime() : options.runtime ?? null;
  if (runtime?.sessionService) {
    const local = await resolveAtRuntime(runtime, id);
    if (local.found) return { laneId: local.laneId, scope: local.scope, row: local.row, runtime: local.runtime };
  }
  const locateChat = options.locateChat ?? registeredChatLocator;
  if (!locateChat) return null;
  const located = await locateChat(id);
  if (!located) return null;
  const remote = await resolveAtRuntime(located.runtime, id, located.scope);
  if (!remote.found) return null;
  return { laneId: remote.laneId, scope: remote.scope, row: remote.row, runtime: remote.runtime };
}

/**
 * Resolve one chat / tracked agent CLI / side chat in a known runtime from its
 * real session row. `scope` is the verified scope of that runtime when the
 * caller already knows it (for example `located.scope.kind` in the brain).
 */
export async function resolveCloudRunnerLaneForChat(
  runtime: CloudRunnerLaneRuntime,
  chatSessionId: string,
  scope?: CloudRunnerLaneScope,
): Promise<string | null> {
  const id = typeof chatSessionId === "string" ? chatSessionId.trim() : "";
  if (!id) throw new Error("Couldn't confirm which chat belongs to this lane.");
  const resolved = await resolveAtRuntime(runtime, id, scope);
  if (!resolved.found) throw unknownChatError(id);
  return resolved.laneId;
}

/**
 * The resolver handed to `buildCloudAgentActionsBundle` and
 * `createCloudBrainAccess`. It reads the local runtime's session row first,
 * then falls back to the registered cross-scope locator. A confirmed personal
 * or scout chat resolves to `null`; an unknown or unresolvable chat throws.
 */
export function createCloudRunnerLaneResolver(options: {
  runtime?: CloudRunnerLaneRuntime | (() => CloudRunnerLaneRuntime | null | undefined) | null;
  locateChat?: CloudRunnerChatLocator | null;
} = {}): CloudRunnerLaneResolver {
  return async (chatSessionId: string): Promise<string | null> => {
    const id = typeof chatSessionId === "string" ? chatSessionId.trim() : "";
    if (!id) throw new Error("Couldn't confirm which chat belongs to this lane.");
    const runtime = typeof options.runtime === "function" ? options.runtime() : options.runtime ?? null;
    if (runtime?.sessionService) {
      const local = await resolveAtRuntime(runtime, id);
      if (local.found) return local.laneId;
    }
    const locateChat = options.locateChat ?? registeredChatLocator;
    if (locateChat) {
      const located = await locateChat(id);
      if (located) {
        const remote = await resolveAtRuntime(located.runtime, id, located.scope);
        if (remote.found) return remote.laneId;
      }
    }
    throw unknownChatError(id);
  };
}

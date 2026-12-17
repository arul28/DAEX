/**
 * Machine-wide RPC handler for `ledger.*` methods on the DAEX brain
 * (`multiProjectRpcServer.ts`).
 */

import path from "node:path";
import { accountRepoScopeKey as repoScopeKeyOf } from "../../../../desktop/src/shared/accountSettingsScope";
import {
  isAgentLedgerCategory,
  isAgentLedgerSeverity,
  isAgentLedgerSource,
  isAgentLedgerStatus,
} from "../../../../desktop/src/shared/agentLedger";
import { readGitOriginUrl as readCheckoutOriginUrl } from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import {
  installedAgentLedgerAccount,
  type AgentLedgerScrubContext,
} from "../../../../desktop/src/main/services/usage/agentLedgerAccount";
import { JsonRpcError, JsonRpcErrorCode } from "../../jsonrpc";

export type AgentLedgerRpcDeps = {
  method: string;
  params: Record<string, unknown>;
  callerHasRoleAtLeast: (role: "agent" | "cto") => boolean;
  callerIsAgentIdentity: () => boolean;
  callerChatSessionId: () => string | null;
  findProjectByRootPath: (rootPath: string) => { projectId: string; rootPath: string } | null;
  getBootedScope: (projectId: string) => Promise<{
    runtime: {
      sessionService: {
        get: (id: string) => { toolType?: string | null; ptyId?: string | null; laneId?: string | null } | null;
      };
      /**
       * The raw `terminal_sessions` row carries no model: a chat's current model
       * lives on its chat summary (the same source the session-row projection uses).
       */
      agentChatService?: {
        getSessionSummary: (id: string) => Promise<{ modelId?: string | null; model?: string | null } | null>;
      } | null;
      laneService: {
        resolveWorkspaceById: (id: string) => { branchRef?: string | null } | null;
      };
    };
  } | null> | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function handleAgentLedgerRpc(deps: AgentLedgerRpcDeps): Promise<unknown> {
  const { method, params } = deps;
  const ledger = installedAgentLedgerAccount();
  if (!ledger) {
    throw new JsonRpcError(
      JsonRpcErrorCode.invalidRequest,
      "Agent feedback ledger is unavailable in this runtime.",
    );
  }

  if (method === "ledger.clear") {
    if (!deps.callerHasRoleAtLeast("cto") || deps.callerIsAgentIdentity()) {
      throw new JsonRpcError(
        JsonRpcErrorCode.invalidRequest,
        "ledger.clear is operator-only: run `daex ledger clear` in your own terminal.",
      );
    }
    const cleared = await ledger.clearMyData();
    if (!cleared.ok) {
      throw new JsonRpcError(
        JsonRpcErrorCode.internalError,
        cleared.error ?? "Failed to clear all ledger entries.",
      );
    }
    return cleared;
  }

  if (!deps.callerHasRoleAtLeast("agent")) {
    throw new JsonRpcError(
      JsonRpcErrorCode.invalidRequest,
      `${method} requires the agent role.`,
    );
  }

  const args = isRecord(params.args) ? params.args : {};

  if (method === "ledger.status") {
    if (args.refresh === true) await ledger.refreshAccess(true);
    return ledger.status();
  }

  if (method === "ledger.flush") {
    await ledger.refreshAccess(false);
    return await ledger.flush();
  }

  const bound = deps.callerChatSessionId();
  const requested = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
  if (bound && requested && requested !== bound) {
    throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "This agent can access only its own chat ledger. Omit --session.");
  }
  const agent = deps.callerIsAgentIdentity();
  const resolvedSessionId = bound ?? (agent ? "" : requested);
  const required = agent ? "an active chat session" : "an active chat session or --session <id>";

  if (method === "ledger.list") {
    if (!resolvedSessionId) {
      throw new JsonRpcError(
        JsonRpcErrorCode.invalidParams,
        `ledger.list requires ${required}.`,
      );
    }
    return {
      ok: true,
      sessionId: resolvedSessionId,
      entries: ledger.listSession(resolvedSessionId),
    };
  }

  if (method === "ledger.record") {
    if (!resolvedSessionId) {
      throw new JsonRpcError(
        JsonRpcErrorCode.invalidParams,
        `ledger.record requires ${required}.`,
      );
    }
    const key = typeof args.key === "string" && args.key.trim() ? args.key.trim() : null;
    const category = args.category;
    const surface = typeof args.surface === "string" && args.surface.trim() ? args.surface.trim() : null;
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    if (!summary) {
      throw new JsonRpcError(
        JsonRpcErrorCode.invalidParams,
        "ledger.record requires a non-empty summary.",
      );
    }
    if (category !== undefined && !isAgentLedgerCategory(category)) {
      throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "Invalid ledger --category.");
    }
    if (args.source !== undefined && !isAgentLedgerSource(args.source)) {
      throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "Invalid ledger --source.");
    }
    if (args.status !== undefined && !isAgentLedgerStatus(args.status)) {
      throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "Invalid ledger --status.");
    }
    if (args.severity !== undefined && !isAgentLedgerSeverity(args.severity)) {
      throw new JsonRpcError(JsonRpcErrorCode.invalidParams, "Invalid ledger --severity.");
    }

    // Capture the active account before awaiting project/session lookup so an
    // account switch mid-RPC can never attribute this entry to the new account.
    const expectedUserId = ledger.currentAccountUserId();

    // Best-effort metadata & local scrub context enrichment (never boots a cold project).
    const callerRoot = typeof params.projectRoot === "string" ? params.projectRoot.trim() : "";
    const callerProject = callerRoot ? deps.findProjectByRootPath(callerRoot) : null;
    let provider: string | null = typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : null;
    let model: string | null = typeof args.model === "string" && args.model.trim() ? args.model.trim() : null;
    let chatMode: string | null = typeof args.chatMode === "string" && args.chatMode.trim() ? args.chatMode.trim() : null;
    const scrubContext: AgentLedgerScrubContext = {
      projectRoot: callerProject?.rootPath ?? (callerRoot || null),
      repoName: callerProject ? path.basename(callerProject.rootPath) : null,
    };

    if (callerProject) {
      try {
        const origin = readCheckoutOriginUrl(callerProject.rootPath);
        if (origin) {
          const scopeKey = repoScopeKeyOf(origin);
          const repoPart = scopeKey?.split("/").pop();
          if (repoPart) scrubContext.repoName = repoPart;
        }
      } catch {
        // Git origin is optional scrub hint only.
      }
      try {
        const booted = deps.getBootedScope(callerProject.projectId);
        const scope = booted ? await booted.catch(() => null) : null;
        const session = scope?.runtime.sessionService.get(resolvedSessionId) ?? null;
        if (session) {
          provider = session.toolType ?? provider;
          chatMode = session.ptyId ? "cli" : "chat";
          try {
            // Null for non-chat (CLI/shell) rows, which have no model to report.
            const chat = await scope?.runtime.agentChatService?.getSessionSummary(resolvedSessionId);
            model = chat?.modelId?.trim() || chat?.model?.trim() || model;
          } catch {
            // Model is optional metadata.
          }
          if (session.laneId) {
            try {
              const workspace = scope?.runtime.laneService.resolveWorkspaceById(session.laneId);
              if (workspace?.branchRef) scrubContext.branchName = workspace.branchRef;
            } catch {
              // Lane may have been removed while the chat remained readable.
            }
          }
        }
      } catch {
        // Session enrichment is optional.
      }
    }

    const recorded = ledger.record({
      expectedUserId,
      sessionId: resolvedSessionId,
      key,
      category,
      source: args.source,
      status: args.status,
      severity: args.severity,
      surface,
      summary,
      wish: typeof args.wish === "string" ? args.wish : null,
      userSentiment: typeof args.userSentiment === "string" ? args.userSentiment : null,
      commandOrError: typeof args.commandOrError === "string" ? args.commandOrError : null,
      provider,
      model,
      chatMode,
      scrubContext,
    });
    if (!recorded.ok) {
      throw new JsonRpcError(
        recorded.code === "invalid" ? JsonRpcErrorCode.invalidParams : JsonRpcErrorCode.invalidRequest,
        recorded.message,
      );
    }
    return recorded;
  }

  throw new JsonRpcError(JsonRpcErrorCode.methodNotFound, `Unknown ledger method: ${method}`);
}

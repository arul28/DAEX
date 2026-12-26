import path from "node:path";
import type { ToolApprovalRequest } from "@cursor/sdk";
import type { PendingInputRequest } from "../../../shared/types";
import { attachAgentCard, buildToolApprovalAgentCard } from "../../../shared/agentCard";
import { pathKey } from "../shared/pathCompare";
import type { CursorSdkHookRequest, CursorSdkToolApprovalRequest } from "./cursorSdkProtocol";

/**
 * Cursor's own question about one call (`local.onToolApproval`), as DAEX's
 * shared approval card.
 *
 * It comes after DAEX's hook has allowed the call: Cursor then runs its own
 * check (Auto-review, team and project rules, protected files) and asks a
 * person about what that check stops. Cursor has no "always", so the card
 * offers Allow and Deny only.
 */

type ApprovalCopy = {
  title: string;
  toolName: string;
  risk: CursorSdkHookRequest["risk"];
  eventKind: "command" | "file_change" | "tool_call";
  /** What the shared card reads its subject from. */
  metadata: Record<string, unknown>;
};

/** Null for a kind this version does not know: the SDK may add some, and the caller refuses them. */
function approvalCopy(req: ToolApprovalRequest): ApprovalCopy | null {
  switch (req.kind) {
    case "shell":
      return {
        title: "Cursor asks before running this command",
        toolName: "Shell",
        risk: "shell",
        eventKind: "command",
        metadata: { input: { command: req.command }, cwd: req.workingDirectory },
      };
    case "write":
      return {
        title: "Cursor asks before changing this file",
        toolName: "Write",
        risk: "write",
        eventKind: "file_change",
        metadata: {
          input: { file_path: req.path },
          subjectText: [req.path, req.isNewFile ? `New file:\n${req.diff}` : req.diff].join("\n\n"),
        },
      };
    case "delete":
      return {
        title: "Cursor asks before deleting this file",
        toolName: "Delete",
        risk: "write",
        eventKind: "file_change",
        metadata: { input: { file_path: req.path } },
      };
    case "read":
      return {
        title: "Cursor asks before reading this file",
        toolName: "Read",
        risk: "read",
        eventKind: "tool_call",
        metadata: { input: { file_path: req.path } },
      };
    case "mcp":
      return {
        title: `Cursor asks before using ${req.toolName} from ${req.serverName}`,
        toolName: req.toolName,
        risk: "network",
        eventKind: "tool_call",
        metadata: {
          serverName: req.serverName,
          ...(Object.keys(req.args).length ? { subjectText: JSON.stringify(req.args, null, 2) } : {}),
        },
      };
    default:
      return null;
  }
}

export type CursorToolApprovalCard = {
  request: PendingInputRequest;
  toolName: string;
  eventKind: ApprovalCopy["eventKind"];
};

export function buildCursorToolApprovalCard(
  req: CursorSdkToolApprovalRequest,
  turnId: string | null,
): CursorToolApprovalCard | null {
  const copy = approvalCopy(req);
  if (!copy) return null;
  const reason = "reason" in req ? req.reason?.trim() : undefined;
  const request: PendingInputRequest = {
    requestId: req.id,
    itemId: req.id,
    source: "cursor",
    kind: "permissions",
    title: copy.title,
    ...(reason ? { description: reason } : {}),
    questions: [],
    allowsFreeform: false,
    blocking: true,
    canProceedWithoutAnswer: false,
    options: [
      { label: "Allow", value: "allow_once" },
      { label: "Deny", value: "reject_once" },
    ],
    providerMetadata: {
      cursorSdk: true,
      cursorToolApproval: req.kind,
      toolName: copy.toolName,
      risk: copy.risk,
      ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
      ...copy.metadata,
    },
    turnId,
  };
  attachAgentCard(request, buildToolApprovalAgentCard({ request, offersAllowForChat: false }));
  return { request, toolName: copy.toolName, eventKind: copy.eventKind };
}

/**
 * One delete, named by its call and its file.
 *
 * Cursor asks about every delete, not only one its check stops, and its
 * question holds the path and nothing else: no reason, no flag. So when DAEX's
 * own card just got an Allow for the same call and the same file, a second card
 * would show the person nothing new. Every other kind carries Cursor's reason,
 * which DAEX's first card could not show, and always gets its own card.
 */
function deleteKey(toolCallId: string, filePath: string): string {
  return JSON.stringify([toolCallId, pathKey(filePath)]);
}

/** The delete a DAEX hook card is about, or null for any other call. */
export function cursorDeleteKeyOfHook(hook: Pick<CursorSdkHookRequest, "toolName" | "toolInput" | "raw" | "cwd">): string | null {
  if (hook.toolName.trim().toLowerCase() !== "delete") return null;
  const raw = hook.raw as { tool_use_id?: unknown } | null | undefined;
  const input = hook.toolInput as { file_path?: unknown; path?: unknown } | null | undefined;
  const callId = raw?.tool_use_id;
  const named = [input?.file_path, input?.path].filter((value): value is string => typeof value === "string" && value.length > 0);
  // Two spellings that disagree name no one file.
  if (typeof callId !== "string" || !callId || new Set(named).size !== 1) return null;
  return deleteKey(callId, path.resolve(hook.cwd, named[0]!));
}

export function cursorDeleteKeyOfApproval(req: ToolApprovalRequest): string | null {
  return req.kind === "delete" && req.toolCallId ? deleteKey(req.toolCallId, req.path) : null;
}

import type { AcpSessionUpdate } from "./acpProtocolTypes";

/**
 * Antigravity (`agy acp`) leaks swarm-worker and subagent tool calls onto the
 * parent's `session/update` stream with `toolCallId = "<childUuid>:<callId>"`.
 * Approval prompts arrive independently via `session/request_permission` and
 * never depend on these leaked `tool_call` / `tool_call_update` notifications.
 */
const ANTIGRAVITY_CHILD_TOOL_CALL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):.+$/i;

export function isAntigravityChildToolCallId(
  toolCallId: string | null | undefined,
  parentSessionId?: string | null,
): boolean {
  if (!toolCallId) return false;
  const match = ANTIGRAVITY_CHILD_TOOL_CALL_ID_RE.exec(toolCallId.trim());
  if (!match) return false;
  const parent = parentSessionId?.trim().toLowerCase();
  if (parent && match[1]!.toLowerCase() === parent) return false;
  return true;
}

export function isAntigravityChildToolCallUpdate(
  update: AcpSessionUpdate,
  parentSessionId?: string | null,
): boolean {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return false;
  }
  return isAntigravityChildToolCallId(update.toolCallId, parentSessionId);
}

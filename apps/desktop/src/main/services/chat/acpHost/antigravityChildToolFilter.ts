import type { AcpChildQuestions } from "./acpHostTypes";
import type { AcpSessionUpdate } from "./acpProtocolTypes";

/**
 * Antigravity (`agy acp`) leaks swarm-worker and subagent tool calls onto the
 * parent's `session/update` stream with `toolCallId = "<childUuid>:<callId>"`.
 * Approval prompts arrive independently via `session/request_permission` and
 * never depend on these leaked `tool_call` / `tool_call_update` notifications.
 */
const ANTIGRAVITY_CHILD_TOOL_CALL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):.+$/i;

/** The subagent's conversation id in a `<childUuid>:<callId>`; null for the chat's own call. */
function antigravityChildOf(toolCallId: string | null | undefined, parentSessionId?: string | null): string | null {
  const child = ANTIGRAVITY_CHILD_TOOL_CALL_ID_RE.exec(toolCallId?.trim() ?? "")?.[1];
  if (!child) return null;
  const parent = parentSessionId?.trim().toLowerCase();
  return parent && child.toLowerCase() === parent ? null : child;
}

export function isAntigravityChildToolCallId(
  toolCallId: string | null | undefined,
  parentSessionId?: string | null,
): boolean {
  return antigravityChildOf(toolCallId, parentSessionId) !== null;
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

/** agy's words in the failed frame of a question that nobody answered in time (1.6.4). */
const ANTIGRAVITY_ANSWER_TIMEOUT_RE = /timed out waiting for user response/i;

/**
 * A subagent's permission question. agy waits without a limit for the main
 * agent's, and 60 s for a subagent's (1.6.4). Then it sends no cancel: the
 * tool call goes to `failed`, and the subagent goes on without it. An answer
 * that comes later is ignored without an error, so the frame is the only sign
 * that the card is over.
 */
export const antigravityChildQuestions: AcpChildQuestions = {
  askedBy: antigravityChildOf,
  waitsMs: 60_000,
  readEnd: (update) => {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
    if (update.status !== "failed") return null;
    const said = JSON.stringify([update.content ?? null, update.rawOutput ?? null]);
    return ANTIGRAVITY_ANSWER_TIMEOUT_RE.test(said) ? "timed_out" : "dropped";
  },
};

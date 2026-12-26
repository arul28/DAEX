/**
 * The conversation a Claude or Codex terminal is in now, from the hooks DAEX
 * already adds to its launch. `/clear` (Codex: `/new`), an in-app `/resume`
 * and a fork go on under a new session id, and a terminal that kept its first
 * one would reopen the conversation the person left.
 *
 * The hook process (`ade __ade-cli-turn-hook`) decides, because only it sees
 * the CLI's environment and files; the runtime takes the two fields it adds.
 * Seen in Claude Code 2.1.358 and Codex 0.180.0:
 * - A subagent's hook carries its PARENT's `session_id`, plus an `agent_id`.
 * - A session Claude runs in the background (its agents view) fires the same
 *   hooks with the same token and its own `session_id`, with no `agent_id`;
 *   `CLAUDE_JOB_DIR` in the hook's environment is what tells it apart.
 * - Codex's `/side` chat fires Stop with its own `session_id` and no
 *   `agent_id`; its rollout says `thread_source: "tui_side_chat"`.
 * - A Codex turn that `/new` left running still ends, and fires Stop, after
 *   the new conversation's first one.
 */
import { stringField } from "./text";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** When a UUIDv7 (Codex's turn ids) was made, epoch ms; null for any other id. */
export function uuidV7Ms(id: string | null | undefined): number | null {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/iu.exec(id ?? "");
  return match ? Number.parseInt(`${match[1]}${match[2]}`, 16) : null;
}

/** Whether a rollout's first record (`session_meta`) is a conversation the person holds: not a side chat, not a subagent. */
export function isCodexMainThreadMeta(record: unknown): boolean {
  const payload = (record as { type?: unknown; payload?: unknown } | null)?.type === "session_meta"
    ? (record as { payload?: unknown }).payload as Record<string, unknown> | null
    : null;
  if (!payload || typeof payload !== "object") return false;
  // Rollouts from before Codex wrote `thread_source` have neither field.
  return (payload.thread_source == null || payload.thread_source === "user") && !stringField(payload, "parent_thread_id");
}

/**
 * The fields that name the terminal's conversation, or none when this hook
 * does not prove one. Only an event that means the conversation holds a
 * message counts, so a terminal never moves to one that is still empty.
 * `conversation_at` orders reports (each hook is its own process): when the
 * prompt was sent for Claude, when the turn started for Codex.
 */
export function cliHookConversationSummary(args: {
  provider: "claude" | "codex";
  payload: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  hookStartedAtMs: number;
  /** The first record of Codex's rollout (`transcript_path`), or null when it cannot be read. */
  readCodexSessionMeta: () => unknown;
}): Record<string, string> {
  const { provider, payload } = args;
  const id = stringField(payload, "session_id") ?? "";
  if (!UUID.test(id) || stringField(payload, "agent_id")) return {};
  const event = stringField(payload, "hook_event_name");
  let at = args.hookStartedAtMs;
  if (provider === "claude") {
    if (event !== "UserPromptSubmit" || args.env.CLAUDE_JOB_DIR?.trim()) return {};
  } else {
    if (event !== "Stop" || !isCodexMainThreadMeta(args.readCodexSessionMeta())) return {};
    at = uuidV7Ms(stringField(payload, "turn_id")) ?? at;
  }
  return { conversation_id: id, conversation_at: String(Math.round(at)) };
}

/** What `cliHookConversationSummary` put in a hook's report, or null. */
export function cliHookConversation(payload: Record<string, unknown>): { id: string; at: number } | null {
  const id = stringField(payload, "conversation_id") ?? "";
  const at = Number(stringField(payload, "conversation_at") ?? Number.NaN);
  return UUID.test(id) && Number.isFinite(at) ? { id, at } : null;
}

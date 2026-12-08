import { isUsageLimitChatError } from "../../../shared/chatAutoResume";

/**
 * `chat.recoverTurn` `resume_turn` for local Cursor chats (ADE-350): which
 * interrupted turn a chat can continue with `agent.resumeTurn()`, and when a
 * failed turn offers it. The chat service owns the lifecycle; this is the
 * record and its rules.
 */

/** DAEX's words when it asks an agent to pick up the user's last request after an interruption. */
export const INTERRUPTED_TURN_REASK_TEXT = "Resume the interrupted work from the user's last request. Re-check the current workspace state, continue safely, and report progress.";

/**
 * A local Cursor turn that ended stopped, failed or with its worker gone, after
 * Cursor started its run: the turn `resume_turn` continues. Any later turn
 * supersedes it, and it belongs to the agent it ran on (a rotation leaves
 * nothing to resume).
 */
export type CursorResumableTurn = {
  turnId: string;
  agentId: string;
  reason: "stopped" | "failed" | "worker_exit";
  at: string;
};

/** The persisted record, or undefined when it is missing or malformed. */
export function readCursorResumableTurn(value: unknown): CursorResumableTurn | undefined {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : null;
  const turnId = typeof record?.turnId === "string" ? record.turnId.trim() : "";
  const agentId = typeof record?.agentId === "string" ? record.agentId.trim() : "";
  const reason = record?.reason;
  if (!turnId || !agentId || (reason !== "stopped" && reason !== "failed" && reason !== "worker_exit")) return undefined;
  return { turnId, agentId, reason, at: typeof record?.at === "string" ? record.at : "" };
}

/**
 * Whether a failed Cursor turn offers `resume_turn`. Not after an auth or
 * usage-limit failure: a resume fails the same way, and the sign-in and
 * usage-limit cards are the next step.
 */
export function cursorFailureOffersResume(failure: {
  message?: string | null;
  errorInfo?: string | { category?: string | null } | null;
}): boolean {
  const category = typeof failure.errorInfo === "object" && failure.errorInfo ? failure.errorInfo.category : null;
  if (category === "auth" || category === "agent_cli_auth") return false;
  return !isUsageLimitChatError(failure);
}

/** The `turn_resumable` offer clients were told: the turn and why it stopped. */
export type CursorResumableOffer = Pick<CursorResumableTurn, "turnId" | "reason">;

/** What clients should be offered now: the record's turn, once no turn runs. */
export function cursorResumableOfferFor(
  record: CursorResumableTurn | undefined,
  turnRunning: boolean,
): CursorResumableOffer | null {
  return record && !turnRunning ? { turnId: record.turnId, reason: record.reason } : null;
}

export function sameCursorResumableOffer(a: CursorResumableOffer | null, b: CursorResumableOffer | null): boolean {
  return a?.turnId === b?.turnId && a?.reason === b?.reason;
}

/** The persisted offer, or undefined when it is missing or malformed. */
export function readCursorResumableOffer(value: unknown): CursorResumableOffer | undefined {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : null;
  const turnId = typeof record?.turnId === "string" ? record.turnId.trim() : "";
  const reason = record?.reason;
  if (!turnId || (reason !== "stopped" && reason !== "failed" && reason !== "worker_exit")) return undefined;
  return { turnId, reason };
}

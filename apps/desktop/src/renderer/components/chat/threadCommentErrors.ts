import {
  THREAD_COMMENT_GONE_MESSAGE,
  THREAD_COMMENT_MISSING_MESSAGE,
  THREAD_COMMENT_REVISION_CHANGED_MESSAGE,
} from "../../../shared/threadComments";
import { BRAND } from "../../../shared/brand";
import { ipcErrorMessage, isConnectionTroubleText } from "../../lib/format";

const TRANSIENT_ERROR_CODES = new Set([
  "host_unavailable",
  "disconnected",
  "not_connected",
  "connection_lost_outcome_unknown",
  "restoration_missing",
  "timeout",
]);
const PERMANENT_ERROR_CODES = new Set(["unsupported_action", "unknown_action", "command_rejected"]);
const TRANSIENT_ERROR_REGEX = /\b(timeout|disconnected|not connected|not_connected|host_unavailable|connection_lost_outcome_unknown|connection lost|socket closed|network|failed to fetch|econnreset|econnrefused|etimedout|relay closed|relay unavailable|temporarily unavailable)\b/i;

export function threadCommentRawError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The host's answer for a comment that is not there anymore: a send took it, or it was deleted elsewhere. */
export function isThreadCommentGone(error: unknown): boolean {
  const text = threadCommentRawError(error);
  return text.includes(THREAD_COMMENT_GONE_MESSAGE) || text.includes(THREAD_COMMENT_MISSING_MESSAGE);
}

/** The host's refusal of a tick on a guest's comment whose text changed since. */
export function isThreadCommentRevisionChanged(error: unknown): boolean {
  return threadCommentRawError(error).includes(THREAD_COMMENT_REVISION_CHANGED_MESSAGE);
}

/** Why a send stopped: a guest's comment it was taking no longer has the text the owner ticked. */
export const GUEST_COMMENT_CHANGED_NOT_SENT =
  "Not sent. A guest's comment you ticked changed before your message went out. Review it and press Send again.";

/** True when a failed comment write is a flaky or offline link, not the host's refusal. */
export function isTransientThreadCommentError(error: unknown): boolean {
  if (isThreadCommentGone(error)) return false;
  if (error && typeof error === "object") {
    const { code, name } = error as { code?: unknown; name?: unknown };
    if (typeof code === "string") {
      if (TRANSIENT_ERROR_CODES.has(code)) return true;
      if (PERMANENT_ERROR_CODES.has(code)) return false;
    }
    if (name === "UnsupportedRemoteCommandError") return false;
  }
  const raw = threadCommentRawError(error);
  const cleaned = ipcErrorMessage(error) || raw;
  return !cleaned || isConnectionTroubleText(cleaned) || TRANSIENT_ERROR_REGEX.test(raw);
}

/** An error from a comment write, as a person reads it, and whether it was the link to the chat's machine. */
export type ThreadCommentError = { text: string; connection: boolean };

/** An error from a comment write, as a person reads it (never the IPC wrapper or the bridge timeout). */
export function threadCommentError(error: unknown): ThreadCommentError {
  const text = ipcErrorMessage(error) || (typeof error === "string" ? error : "");
  if (!text || isConnectionTroubleText(text)) {
    return { text: `${BRAND.NAME} didn't hear back from the chat's machine. Try again in a moment.`, connection: true };
  }
  return { text, connection: false };
}

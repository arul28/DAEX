import { classifyTurnFoldEvent } from "../../../shared/chatTurnFold";
import { SPONSORED_PICK_CARD_VARIANT } from "../../../shared/sponsoredPick";
import { SUBAGENT_ANSWER_UNSENT_NOTICE_STATUS } from "../../../shared/types/chat";
import type { ChatTranscriptGroupedEnvelope } from "../chat/chatTranscriptRows";
import { groupedEnvelopeTurnId } from "../chat/chatTranscriptTurnFolds";
import { isReaderAuthoredMessage } from "../chat/chatUserMinimap.logic";

type RowEvent = ChatTranscriptGroupedEnvelope["event"];

/** Keep the reduction and any retry outside both turn folds and quiet wake chains. */
export function isLeadCompactionResult(event: RowEvent): boolean {
  return (event.type === "context_compact" || event.type === "codex_context_compaction") && event.state !== "started";
}

/** The host marks what a Lead writes on a quiet background wake; an explicit update to the person is not. */
function isLeadInternalEvent(event: RowEvent): boolean {
  if (event.type !== "text" && event.type !== "reasoning") return false;
  return event.metadata?.leadInternal === true && event.metadata.leadUserUpdate !== true;
}

type LeadTurns = {
  /** Turns the Lead ended with nothing to tell the person (`done.quiet`): hidden whole. */
  quiet: ReadonlySet<string>;
  /** Turns a background wake ran by itself: nobody wrote in them, so their end line is hidden too. */
  background: ReadonlySet<string>;
  /** Each ended turn's last words: its answer, however short. */
  answers: ReadonlySet<ChatTranscriptGroupedEnvelope>;
};

function leadTurns(rows: readonly ChatTranscriptGroupedEnvelope[], live: boolean): LeadTurns {
  const quiet = new Set<string>();
  const background = new Set<string>();
  const personal = new Set<string>();
  const ended = new Set<string>();
  const lastText = new Map<string, ChatTranscriptGroupedEnvelope>();
  let latestTurn: string | null = null;
  for (const row of rows) {
    const { event } = row;
    const turnId = groupedEnvelopeTurnId(row);
    if (!turnId) continue;
    latestTurn = turnId;
    if (event.type === "done") {
      ended.add(turnId);
      if (event.quiet === true) quiet.add(turnId);
    } else if (isLeadInternalEvent(event) || (event.type === "user_message" && isWakeMessage(event))) background.add(turnId);
    else if (event.type === "user_message" && isReaderAuthoredMessage(event.metadata)) personal.add(turnId);
    else if (event.type === "text" && event.text.trim()) lastText.set(turnId, row);
  }
  for (const turnId of personal) background.delete(turnId);
  const answers = new Set<ChatTranscriptGroupedEnvelope>();
  for (const [turnId, row] of lastText) {
    // A turn a sleeping computer cut off has no end line; a later turn, or a chat at rest, ends it.
    if (ended.has(turnId) || turnId !== latestTurn || !live) answers.add(row);
  }
  return { quiet, background, answers };
}

/** News of the Lead's crew. The chat actions pane lists every child, live. */
function isCrewRow(event: RowEvent): boolean {
  switch (event.type) {
    case "subagent_spawn_anchor":
    case "subagent_result_card":
    case "subagent_card_grid":
    case "subagent_stopped_group":
    case "spawn_wake_divider":
      return true;
    case "system_notice":
      return event.status === "spawn_completed";
    case "user_message":
      // One that could not be delivered still needs the person.
      return event.deliveryState !== "unprocessed"
        && Boolean(event.metadata?.spawnCompletion || event.metadata?.agentRelay || event.metadata?.leadRelay);
    default:
      return false;
  }
}

const PROBLEM_NOTICE_KINDS: ReadonlySet<Extract<RowEvent, { type: "system_notice" }>["noticeKind"]> = new Set([
  "auth", "rate_limit", "provider_health", "thread_error", "warning", "error",
]);

/**
 * What a quiet turn may still hold for the person. What the Lead wrote before
 * it chose to end quietly carries no mark of its own, so a quiet turn keeps
 * only these.
 */
function isForPerson(event: RowEvent): boolean {
  switch (event.type) {
    case "text":
      return event.metadata?.leadUserUpdate === true;
    case "user_message":
      return event.deliveryState === "unprocessed" || isReaderAuthoredMessage(event.metadata);
    case "system_notice":
      return PROBLEM_NOTICE_KINDS.has(event.noticeKind);
    case "context_compact":
    case "codex_context_compaction":
      return isLeadCompactionResult(event);
    case "error":
    case "approval_request":
    case "structured_question":
    case "turn_health_card":
    case "cloud_artifact":
    case "generated_media":
    case "codex_image_generation":
      return true;
    default:
      return false;
  }
}

/** What woke the Lead, when that was not the person. */
function isWakeMessage(event: Extract<RowEvent, { type: "user_message" }>): boolean {
  const { metadata } = event;
  return event.deliveryState !== "unprocessed" && Boolean(
    metadata?.scheduledWake || metadata?.prWatchWake || metadata?.terminalWatchWake || metadata?.hostContinuation
    || metadata?.spawnCompletion || metadata?.agentRelay || metadata?.leadRelay,
  );
}

/** From here on a text is something to read, not a line about the next step. */
const LEAD_ANSWER_CHARS = 280;

function readsAsAnswer(text: string): boolean {
  const words = text.trim();
  return words.length >= LEAD_ANSWER_CHARS || /\n\s*\n/.test(words) || /!\[|\]\(cite:/.test(words);
}

/** Notices the person can act on, though they report no problem. */
const ACTION_NOTICE_STATUSES: ReadonlySet<string> = new Set([SUBAGENT_ANSWER_UNSENT_NOTICE_STATUS, "reset_credit_available"]);

/** Rows about the conversation itself, or with something to press. */
function isConversationRow(event: RowEvent): boolean {
  switch (event.type) {
    case "ade_card":
      return event.variant === SPONSORED_PICK_CARD_VARIANT;
    case "system_notice":
      return typeof event.status === "string" && ACTION_NOTICE_STATUSES.has(event.status);
    case "auto_approval_review":
      return classifyTurnFoldEvent(event) === "keep";
    case "completion_report":
    case "conversation_reset":
    case "interrupt_receipt":
    case "model_handoff":
    case "plan":
    case "queue_recovery":
    case "turn_resumable":
    case "user_message_resolution":
      return true;
    default:
      return false;
  }
}

/**
 * A Lead's thread as the person reads it: their words, the Lead's answers,
 * questions, media and problems. Every turn hides its workings (steps,
 * thoughts, short lines about the next step, CI, pull request and lane news,
 * live compaction): the status line at the end says what goes on now, and each end
 * line opens its turn's steps. Crew reports and quiet background turns are
 * left out whole. "Show every step" in the chat's menu brings all of it back.
 * Returns `rows` itself when nothing is hidden.
 *
 * `live`: a turn runs now, so the newest turn's short last words can still be
 * a line about the next step. A row, once shown, stays.
 */
export function leadTranscriptRows(
  rows: ChatTranscriptGroupedEnvelope[],
  { live = false }: { live?: boolean } = {},
): ChatTranscriptGroupedEnvelope[] {
  const turns = leadTurns(rows, live);
  // The first words after the person's message answer it, however short.
  let owesReply = false;
  const shown = rows.filter((row) => {
    const { event } = row;
    if (isCrewRow(event) || isLeadInternalEvent(event)) return false;
    const turnId = groupedEnvelopeTurnId(row);
    if (turnId && turns.quiet.has(turnId)) return isForPerson(event);
    if (event.type === "user_message") {
      if (isWakeMessage(event)) return false;
      owesReply = true;
      return true;
    }
    if (event.type === "text") {
      if (!event.text.trim()) return false;
      const repliesNow = owesReply;
      owesReply = false;
      return repliesNow || isForPerson(event) || turns.answers.has(row) || readsAsAnswer(event.text);
    }
    if (event.type === "done") return event.status !== "completed" || !turnId || !turns.background.has(turnId);
    return isForPerson(event) || isConversationRow(event);
  });
  return shown.length === rows.length ? rows : shown;
}

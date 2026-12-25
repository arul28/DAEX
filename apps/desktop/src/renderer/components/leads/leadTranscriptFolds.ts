import type { ChatTranscriptGroupedEnvelope } from "../chat/chatTranscriptRows";
import { groupedEnvelopeTurnId } from "../chat/chatTranscriptTurnFolds";
import { isReaderAuthoredMessage } from "../chat/chatUserMinimap.logic";

type RowEvent = ChatTranscriptGroupedEnvelope["event"];

/** The host marks what a Lead writes on a quiet background wake; an explicit update to the person is not. */
function isLeadInternalEvent(event: RowEvent): boolean {
  if (event.type !== "text" && event.type !== "reasoning") return false;
  return event.metadata?.leadInternal === true && event.metadata.leadUserUpdate !== true;
}

type LeadBackgroundTurns = {
  /** Turns the Lead ended with nothing to tell the person (`done.quiet`): hidden whole. */
  quiet: ReadonlySet<string>;
  /** Turns a background wake ran by itself: nobody wrote in them, so their workings are hidden. */
  background: ReadonlySet<string>;
};

function leadBackgroundTurns(rows: readonly ChatTranscriptGroupedEnvelope[]): LeadBackgroundTurns {
  const quiet = new Set<string>();
  const background = new Set<string>();
  const personal = new Set<string>();
  for (const row of rows) {
    const { event } = row;
    const turnId = groupedEnvelopeTurnId(row);
    if (!turnId) continue;
    if (event.type === "done" && event.quiet === true) quiet.add(turnId);
    else if (isLeadInternalEvent(event)) background.add(turnId);
    else if (event.type === "user_message" && isReaderAuthoredMessage(event.metadata)) personal.add(turnId);
  }
  for (const turnId of personal) background.delete(turnId);
  return { quiet, background };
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

/** The workings of a background turn: what woke it, its steps, and its end when nothing went wrong. */
function isBackgroundTurnWork(event: RowEvent): boolean {
  switch (event.type) {
    case "reasoning":
    case "work_log_group":
    case "scheduled_wake_divider":
    case "turn_details":
      return true;
    case "done":
      return event.status === "completed";
    case "user_message":
      return event.deliveryState !== "unprocessed"
        && Boolean(
          event.metadata?.scheduledWake
          || event.metadata?.prWatchWake
          || event.metadata?.terminalWatchWake
          || event.metadata?.hostContinuation,
        );
    default:
      return false;
  }
}

/**
 * A Lead's thread as the person reads it: their words, the Lead's replies,
 * questions, proof and errors. Crew reports, spawn cards and quiet background
 * turns are left out whole. Returns `rows` itself when nothing is.
 */
export function leadTranscriptRows(rows: ChatTranscriptGroupedEnvelope[]): ChatTranscriptGroupedEnvelope[] {
  const turns = leadBackgroundTurns(rows);
  const shown = rows.filter((row) => {
    const { event } = row;
    if (isCrewRow(event) || isLeadInternalEvent(event)) return false;
    if (turns.quiet.size === 0 && turns.background.size === 0) return true;
    const turnId = groupedEnvelopeTurnId(row);
    if (!turnId) return true;
    if (turns.quiet.has(turnId)) return isForPerson(event);
    return !turns.background.has(turnId) || !isBackgroundTurnWork(event);
  });
  return shown.length === rows.length ? rows : shown;
}

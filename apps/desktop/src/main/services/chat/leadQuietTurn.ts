import type { AgentChatEvent, AgentChatEventMetadata, AgentChatProvider } from "../../../shared/types/chat";
import { ctoTurnReadsNewMessage } from "./ctoQuietTurn";

/** What a Lead's background wake turn has done so far, for `daex chat no-reply`. */
export type LeadWakeTurn = {
  /** The Lead ended this turn with no reply: its later events are internal and its `done` is quiet. */
  silent: boolean;
  /**
   * News came in after the no-reply and reopened the turn. The end stays quiet
   * until the Lead says something about it (`reply`).
   */
  reopened: boolean;
  /** An error or a card already reached the person, so the end is not quiet. */
  surfaced: boolean;
  /** An explicit user update reached the person: it shows, and the end still tells them, even when the rest is hidden. */
  updated?: boolean;
  /** Characters of normal reply text written in this turn. */
  replyChars: number;
  /** The start of the text the person would see: this turn's, or since news reopened it. */
  reply: string;
  /** Commands and helpers this turn started that still run: what comes of them can be news. */
  runningWork: Set<string>;
  /** The Lead's own words to DAEX that still run: later events of one may not repeat its command text. */
  housekeeping: Set<string>;
};

export function newLeadWakeTurn(): LeadWakeTurn {
  return { silent: false, reopened: false, surfaced: false, replyChars: 0, reply: "", runningWork: new Set(), housekeeping: new Set() };
}

/** Words that only confirm that a report came in; the prompt forbids them (`buildLeadPrompt`). */
const ACKNOWLEDGEMENTS: ReadonlySet<string> = new Set([
  "noted", "got it", "ok", "okay", "understood", "acknowledged", "received", "thanks", "thank you", "will do", "great", "perfect",
]);

/** Long enough that no text made only of those words reaches it. */
const REPLY_START_CHARS = 200;

/**
 * Whether a reply says nothing beyond that a report came in: "Noted.",
 * "Got it, thanks!". Every part must be such a word, so a reply with any news
 * in it, however short ("Noted, the deploy broke"), is none.
 */
function onlyAcknowledges(reply: string): boolean {
  return reply.length < REPLY_START_CHARS && reply.toLowerCase().split(/[^\p{L}\p{N}'’ \t]+/u)
    .every((part) => !part.trim() || ACKNOWLEDGEMENTS.has(part.trim().replace(/\s+/g, " ")));
}

/** The events of a silent Lead turn that say what it did; status, errors, cards and `done` stay as they are. */
const LEAD_INTERNAL_EVENT_TYPES: ReadonlySet<AgentChatEvent["type"]> = new Set<AgentChatEvent["type"]>([
  "text", "reasoning", "tool_call", "tool_result", "command", "file_change", "web_search",
]);

function asLeadInternalEvent(event: AgentChatEvent): AgentChatEvent {
  if (!LEAD_INTERNAL_EVENT_TYPES.has(event.type)) return event;
  const metadata = (event as { metadata?: AgentChatEventMetadata | null }).metadata;
  if (metadata?.leadUserUpdate === true || metadata?.leadInternal === true) return event;
  return { ...event, metadata: { ...(metadata ?? {}), leadInternal: true } } as AgentChatEvent;
}

/** The Lead's own words to DAEX (the no-reply itself, its status line): their end is no news. */
const LEAD_HOUSEKEEPING_COMMAND = /\bchat\s+no-reply\b|^[^;&|\n]*\bchat\s+note\b[^;&|\n]*$/i;

/** A command or a helper starts or ends. True when one ended that this turn waited for. */
function leadWorkEnded(wake: LeadWakeTurn, event: AgentChatEvent): boolean {
  const key = event.type === "command"
    ? event.logicalItemId ?? event.itemId
    : event.type === "subagent_started" || event.type === "subagent_result"
      ? event.taskId
      : null;
  if (!key) return false;
  if (event.type === "subagent_started" || (event.type === "command" && event.status === "running")) {
    if (event.type === "command" && LEAD_HOUSEKEEPING_COMMAND.test(event.command)) {
      wake.housekeeping.add(key);
      // Its first events may have come without the text.
      wake.runningWork.delete(key);
    } else if (!wake.housekeeping.has(key)) {
      wake.runningWork.add(key);
    }
    return false;
  }
  if (wake.housekeeping.delete(key)) return false;
  return wake.runningWork.delete(key);
}

/**
 * Applies one event of a Lead's background turn to its state, in place, and
 * answers the event to commit: tagged internal while the turn is silent. As
 * for a scout (`stepCtoQuietTurn`), news that arrives after the no-reply opens
 * the turn again: a report the turn reads, or work it started that ends.
 */
export function stepLeadWakeTurn(wake: LeadWakeTurn, event: AgentChatEvent, provider: AgentChatProvider): AgentChatEvent {
  const isNews = leadWorkEnded(wake, event)
    || (event.type === "user_message" && ctoTurnReadsNewMessage(event, provider));
  if (isNews && wake.silent) {
    wake.silent = false;
    wake.reopened = true;
    wake.reply = "";
    // The result itself belongs to the work that was hidden.
    return asLeadInternalEvent(event);
  }
  if (event.type === "error" || event.type === "approval_request" || event.type === "structured_question") {
    wake.surfaced = true;
    wake.silent = false;
    wake.reopened = false;
  } else if (event.type === "text" && event.metadata?.leadUserUpdate !== true) {
    // A lone "." is what a harness that refuses an empty final message makes the Lead write.
    if (wake.reopened && /^[\s.]*$/.test(event.text)) return asLeadInternalEvent(event);
    if (!wake.silent && wake.reply.length < REPLY_START_CHARS) wake.reply += event.text;
    wake.replyChars += event.text.trim().length;
  }
  return wake.silent ? asLeadInternalEvent(event) : event;
}

/**
 * Whether the turn ends with nothing for the person: hidden by a no-reply, or
 * all it says is that a report came in. Decided at the end, as text comes in
 * pieces. `hidesRoutineWakes`: the person did not ask to see every wake.
 */
export function leadWakeEndsQuiet(wake: LeadWakeTurn | null | undefined, hidesRoutineWakes: () => boolean): boolean {
  if (!wake) return false;
  if (wake.silent) return true;
  if (wake.surfaced || !onlyAcknowledges(wake.reply)) return false;
  return wake.reopened || (wake.reply.trim().length > 0 && hidesRoutineWakes());
}

/** What `no-reply` answers while work of this turn still runs; null when nothing does. */
export function leadNoReplyRunningNote(wake: LeadWakeTurn): string | null {
  if (wake.runningWork.size === 0) return null;
  return "Quiet for now: write nothing yet. Something you started in this turn still runs. When it ends, tell the user what came of it if they need to know; otherwise run no-reply again.";
}

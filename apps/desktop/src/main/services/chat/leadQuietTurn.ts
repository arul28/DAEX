import type { AgentChatEvent, AgentChatEventMetadata, AgentChatProvider } from "../../../shared/types/chat";
import { ctoTurnReadsNewMessage } from "./ctoQuietTurn";
import { commandIsOnlyLeadStatus } from "./readOnlyShellCommand";

/** What a Codex command event has as its text when Codex sent none: every piece of output, and an item with no command. */
export const COMMAND_WITHOUT_TEXT = "command";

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
  /** The text the person would see: this turn's, or since news reopened it. */
  reply: string;
  /** The dots and spaces a message opens with after news: hidden until words follow in the same message (".env is missing"). */
  held: { text: string; message: string } | null;
  /** Commands and helpers this turn started that still run: what comes of them can be news. */
  runningWork: Set<string>;
  /** The Lead's own words to DAEX that still run. */
  housekeeping: Set<string>;
  /** The text each running command was last judged by: a provider can repeat it with every piece of output. */
  judged: Map<string, string>;
};

export function newLeadWakeTurn(): LeadWakeTurn {
  return { silent: false, reopened: false, surfaced: false, replyChars: 0, reply: "", held: null, runningWork: new Set(), housekeeping: new Set(), judged: new Map() };
}

/**
 * A whole reply that only confirms that a report came in, which the prompt forbids (`buildLeadPrompt`). A fixed list and
 * an exact match: any other reply shows, however short ("OK?", "Noted, the deploy broke").
 */
const ACKNOWLEDGEMENT = /^(?:noted|got it|ok|understood|acknowledged|will do|thanks)[.!]?$/i;
/** A reply longer than this is none, so no more of it is kept. */
const ACKNOWLEDGEMENT_MAX_CHARS = 16;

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

/**
 * Files a command under the Lead's own words or under its work. An agent can send a command in parts, so its last real
 * text decides. An event with no text keeps what is known, and is work when nothing is.
 */
function judgeLeadCommand(wake: LeadWakeTurn, key: string, text: string): void {
  if (!text.trim() || text === COMMAND_WITHOUT_TEXT) {
    if (!wake.housekeeping.has(key)) wake.runningWork.add(key);
    return;
  }
  if (wake.judged.get(key) === text) return;
  wake.judged.set(key, text);
  const isOwnWords = commandIsOnlyLeadStatus(text);
  (isOwnWords ? wake.housekeeping : wake.runningWork).add(key);
  (isOwnWords ? wake.runningWork : wake.housekeeping).delete(key);
}

/**
 * A command or a helper starts or ends. True when one ended that this turn waited for. The Lead's own words to DAEX (the
 * no-reply itself, its status line) are none, when they are all the command does.
 */
function leadWorkEnded(wake: LeadWakeTurn, event: AgentChatEvent): boolean {
  const key = event.type === "command"
    ? event.logicalItemId ?? event.itemId
    : event.type === "subagent_started" || event.type === "subagent_result"
      ? event.taskId
      : null;
  if (!key) return false;
  if (event.type === "subagent_started") {
    wake.runningWork.add(key);
    return false;
  }
  if (event.type === "command") {
    const runs = event.status === "running";
    // One that this turn never saw run is no news when it ends.
    if (runs || wake.housekeeping.has(key) || wake.runningWork.has(key)) judgeLeadCommand(wake, key, event.command);
    if (runs) return false;
  }
  wake.judged.delete(key);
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
    wake.held = null;
    // The result itself belongs to the work that was hidden.
    return asLeadInternalEvent(event);
  }
  if (event.type === "error" || event.type === "approval_request" || event.type === "structured_question") {
    wake.surfaced = true;
    wake.silent = false;
    wake.reopened = false;
  } else if (event.type === "text" && event.metadata?.leadUserUpdate !== true) {
    // A lone "." is what a harness that refuses an empty final message makes the Lead write.
    const message = event.messageId ?? event.itemId ?? "";
    const opening = wake.held?.message === message ? wake.held.text + event.text : event.text;
    if (wake.reopened && !wake.reply.trim() && /^[\s.]*$/.test(opening)) {
      wake.held = { text: opening, message };
      return asLeadInternalEvent(event);
    }
    if (wake.held) {
      wake.held = null;
      event = { ...event, text: opening };
    }
    if (!wake.silent && wake.reply.trim().length <= ACKNOWLEDGEMENT_MAX_CHARS) wake.reply = (wake.reply + event.text).trimStart();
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
  if (wake.surfaced) return false;
  const reply = wake.reply.trim();
  if (!reply) return wake.reopened;
  return ACKNOWLEDGEMENT.test(reply) && (wake.reopened || hidesRoutineWakes());
}

/** What `no-reply` answers while work of this turn still runs; null when nothing does. */
export function leadNoReplyRunningNote(wake: LeadWakeTurn): string | null {
  if (wake.runningWork.size === 0) return null;
  return "Quiet for now: write nothing yet. Something you started in this turn still runs. When it ends, tell the user what came of it if they need to know; otherwise run no-reply again.";
}

import type { AgentChatEvent, AgentChatEventMetadata, AgentChatProvider } from "../../../shared/types/chat";
import { ctoTurnReadsNewMessage } from "./ctoQuietTurn";
import { commandEndsWithLeadNoReply, commandIsOnlyLeadStatus, commandMayRunLeadNoReply } from "./readOnlyShellCommand";
import type { ReadOnlyShellDialect } from "./shellWords";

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
  /** The bounded preview of the text the person would see: this turn's, or since news reopened it. */
  reply: string;
  /** Whether any visible reply text in this turn contained `?`, even past the reply buffer. */
  hasQuestionMark: boolean;
  /** Message id of the latest visible text block (tracks the final message the person actually sees). */
  lastMessageId: string | null;
  /** Bounded preview of the latest visible message block (reset when a new message starts after tools). */
  lastMessageReply: string;
  /** The dots and spaces a message opens with after news: hidden until words follow in the same message (".env is missing"). */
  held: { text: string; message: string } | null;
  /** Commands and helpers this turn started that still run: what comes of them can be news. */
  runningWork: Set<string>;
  /** Commands whose own trailing `chat no-reply` ended this turn: their exit is not later work. */
  noReplyInvokers: Set<string>;
  /** Command keys seen running before any command text: a provider can send the text with a later event. */
  unjudgedCommands: Set<string>;
  /** The Lead's own words to DAEX that still run. */
  housekeeping: Set<string>;
  /** Remember the shell from the start event, even when later events only repeat the text. */
  judged: Map<string, { text: string; dialect?: ReadOnlyShellDialect }>;
};

export function newLeadWakeTurn(): LeadWakeTurn {
  return {
    silent: false,
    reopened: false,
    surfaced: false,
    replyChars: 0,
    reply: "",
    hasQuestionMark: false,
    lastMessageId: null,
    lastMessageReply: "",
    held: null,
    runningWork: new Set(),
    noReplyInvokers: new Set(),
    unjudgedCommands: new Set(),
    housekeeping: new Set(),
    judged: new Map(),
  };
}

/**
 * A whole reply that only confirms that a report came in, which the prompt forbids (`buildLeadPrompt`). A fixed list and
 * an exact match: any other reply shows, however short ("OK?", "Noted, the deploy broke").
 */
const ACKNOWLEDGEMENT = /^(?:noted|got it|ok|understood|acknowledged|will do|thanks)[.!]?$/i;
/** Bare quiet sentinel a model sometimes writes as its final message after `no-reply` or on a reopened turn. */
const NO_REPLY_SENTINEL = /^(?:\(|\[)?(?:no[\s_-]?reply|no[\s_-]?update|silent)(?:\)|\])?[.!]?$/i;
/** Reply text is captured up to this many characters for the end-of-turn quiet check; a flag covers `?` beyond it. */
const REPLY_CAPTURE_MAX_CHARS = 512;
/** A self-declared quiet reply is only hidden when it is short and status-only. */
const NO_REPLY_PREFACE_MAX_CHARS = 320;
const NO_REPLY_PREFACE_MAX_LINES = 2;
const NO_REPLY_PREFACE_MAX_LINE_CHARS = 200;
/** Self-declared quiet preface the Lead sometimes writes instead of `daex chat no-reply`. */
const NO_REPLY_PREFACE = /^(?:no (?:reply|user (?:reply|update)|update) (?:needed|due))(?:[\s—–:,-.]|$)/i;
/**
 * Fail-closed guard: any error, failure, blocker, milestone, or user-decision
 * phrase keeps a self-declared quiet reply visible so nothing actionable is
 * ever hidden.
 */
const NO_REPLY_ACTIONABLE_PHRASE = /\b(?:fail(?:ed|ure|ing|s)?|errors?|broken|crash(?:ed|es)?|timeout|timed out|block(?:ed|er|ing)|stuck|merged|deployed|released|shipped|open(?:ed)?|ready|approv\w*|cannot|can't|unable|denied|rejected|conflict\w*|red|paused|limit|should i|would you like|do you want|please (?:confirm|run|arrange|advise|review|relay|check|approve)|needs? you(?:r)?|your (?:call|decision|approval|input)|pick|choose|decide|waiting (?:on|for) you(?:r)?|tell me|let me know)\b/i;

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
function judgeLeadCommand(wake: LeadWakeTurn, key: string, text: string, shell?: ReadOnlyShellDialect): void {
  if (!text.trim() || text === COMMAND_WITHOUT_TEXT) {
    if (!wake.noReplyInvokers.has(key) && !wake.housekeeping.has(key)) {
      wake.runningWork.add(key);
      // Output deltas repeat a running command without its text (Codex sends `command`);
      // only a command whose text was never seen is unjudged.
      if (!wake.judged.has(key)) wake.unjudgedCommands.add(key);
    }
    return;
  }
  const previous = wake.judged.get(key);
  const dialect = shell ?? previous?.dialect;
  if (previous?.text === text && previous.dialect === dialect) return;
  wake.judged.set(key, { text, dialect });
  wake.unjudgedCommands.delete(key);
  // A command that invoked this turn's trailing no-reply stays no news when its text repeats.
  if (wake.noReplyInvokers.has(key) && commandEndsWithLeadNoReply(text, process.platform, dialect)) {
    wake.runningWork.delete(key);
    wake.housekeeping.delete(key);
    return;
  }
  wake.noReplyInvokers.delete(key);
  const isOwnWords = commandIsOnlyLeadStatus(text, process.platform, dialect);
  (isOwnWords ? wake.housekeeping : wake.runningWork).add(key);
  (isOwnWords ? wake.runningWork : wake.housekeeping).delete(key);
}

/**
 * The Lead's `daex chat no-reply` went through: a running command whose own
 * last step is that no-reply (with only housekeeping after it) has nothing
 * left to report when it exits, so its exit is not news. Only an unambiguous
 * invoker is claimed: when a status-only command or another running command
 * that could run no-reply exists, or an earlier claimed invoker still runs,
 * nothing is claimed and the turn stays fail-safe.
 */
export function noteLeadNoReplyInvoked(wake: LeadWakeTurn): void {
  // A repeat no-reply from an already claimed invoker belongs to it, not to a
  // command that started after the turn went silent.
  if (wake.noReplyInvokers.size > 0) return;
  if (wake.unjudgedCommands.size > 1) return;
  let key = wake.unjudgedCommands.values().next().value;
  // Include status-only callers and commands with work after no-reply in the
  // ambiguity check, but never take either out of its current set.
  for (const [id, { text, dialect }] of wake.judged) {
    if (!commandMayRunLeadNoReply(text, process.platform, dialect)) continue;
    if (key !== undefined || !wake.runningWork.has(id) || !commandEndsWithLeadNoReply(text, process.platform, dialect)) return;
    key = id;
  }
  if (key === undefined) return;
  wake.runningWork.delete(key);
  wake.unjudgedCommands.delete(key);
  wake.noReplyInvokers.add(key);
}

/**
 * A command or a helper starts or ends. True when one ended that this turn waited for. The Lead's own words to DAEX (the
 * no-reply itself, its status line) are none, when they are all the command does.
 */
function leadWorkEnded(wake: LeadWakeTurn, event: AgentChatEvent, dialect?: ReadOnlyShellDialect): boolean {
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
    if (runs || wake.housekeeping.has(key) || wake.runningWork.has(key) || wake.noReplyInvokers.has(key)) {
      judgeLeadCommand(wake, key, event.command, dialect);
    }
    if (runs) return false;
  }
  wake.judged.delete(key);
  wake.unjudgedCommands.delete(key);
  if (wake.housekeeping.delete(key)) return false;
  if (wake.noReplyInvokers.delete(key)) return false;
  return wake.runningWork.delete(key);
}

/**
 * Applies one event of a Lead's background turn to its state, in place, and
 * answers the event to commit: tagged internal while the turn is silent. As
 * for a scout (`stepCtoQuietTurn`), news that arrives after the no-reply opens
 * the turn again: a report the turn reads, or work it started that ends.
 */
export function stepLeadWakeTurn(wake: LeadWakeTurn, event: AgentChatEvent, provider: AgentChatProvider, dialect?: ReadOnlyShellDialect): AgentChatEvent {
  const isNews = leadWorkEnded(wake, event, dialect)
    || (event.type === "user_message" && ctoTurnReadsNewMessage(event, provider));
  if (isNews && wake.silent) {
    wake.silent = false;
    wake.reopened = true;
    wake.reply = "";
    wake.lastMessageId = null;
    wake.lastMessageReply = "";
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
    if (!wake.silent && event.metadata?.leadInternal !== true) {
      if (event.text.includes("?")) wake.hasQuestionMark = true;
      const msgKey = message || null;
      if (msgKey !== null && wake.lastMessageId !== null && msgKey !== wake.lastMessageId) {
        wake.lastMessageReply = "";
      }
      if (msgKey !== null) wake.lastMessageId = msgKey;
      if (wake.lastMessageReply.length < REPLY_CAPTURE_MAX_CHARS) {
        wake.lastMessageReply = (wake.lastMessageReply + event.text).trimStart().slice(0, REPLY_CAPTURE_MAX_CHARS);
      }
      if (wake.reply.length < REPLY_CAPTURE_MAX_CHARS) {
        wake.reply = (wake.reply + event.text).trimStart().slice(0, REPLY_CAPTURE_MAX_CHARS);
      }
    }
    wake.replyChars += event.text.trim().length;
  }
  return wake.silent ? asLeadInternalEvent(event) : event;
}

/**
 * Whether the turn ends with nothing for the person: hidden by a no-reply, or
 * all it says is that a report came in or a short self-declared quiet status.
 * Decided at the end, as text comes in pieces. `hidesRoutineWakes`: the person
 * did not ask to see every wake.
 */
export function leadWakeEndsQuiet(wake: LeadWakeTurn | null | undefined, hidesRoutineWakes: () => boolean): boolean {
  if (!wake) return false;
  if (wake.surfaced) return false;
  if (wake.silent) return true;
  if (wake.updated) return false;
  const reply = wake.reply.trim();
  if (!reply) return wake.reopened && !wake.hasQuestionMark;
  const hides = wake.reopened || hidesRoutineWakes();
  if (!hides || wake.hasQuestionMark) return false;
  if (ACKNOWLEDGEMENT.test(reply) || NO_REPLY_SENTINEL.test(reply)) return true;
  // Whole-turn guard: if the turn already emitted a substantial or actionable
  // message earlier, a trailing "No reply needed" / "(no-reply)" must NEVER
  // hide the whole turn.
  if (wake.replyChars > NO_REPLY_PREFACE_MAX_CHARS) return false;
  if (NO_REPLY_ACTIONABLE_PHRASE.test(reply)) return false;
  const finalReply = (wake.lastMessageReply || reply).trim();
  if (!finalReply) return false;
  if (NO_REPLY_SENTINEL.test(finalReply)) return true;
  if (!NO_REPLY_PREFACE.test(finalReply)) return false;
  if (finalReply.length > NO_REPLY_PREFACE_MAX_CHARS) return false;
  if (NO_REPLY_ACTIONABLE_PHRASE.test(finalReply)) return false;
  if (/\n[ \t]*\n/.test(finalReply)) return false;
  const lines = finalReply.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > NO_REPLY_PREFACE_MAX_LINES) return false;
  if (lines.length > 1 && lines.some((line) => line.length > NO_REPLY_PREFACE_MAX_LINE_CHARS)) return false;
  return true;
}

/** What `no-reply` answers while work of this turn still runs; null when nothing does. */
export function leadNoReplyRunningNote(wake: LeadWakeTurn): string | null {
  if (wake.runningWork.size === 0) return null;
  return "Quiet for now. If the result has nothing for the user, end the turn without writing anything — do not run no-reply again.";
}

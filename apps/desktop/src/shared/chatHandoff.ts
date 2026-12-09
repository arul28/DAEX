/**
 * Cross-talk between chats and scouts, as the transcript shows it.
 *
 * Two sides of one ask:
 * - The asker's side: an `askBot` call (the answer comes back later as a
 *   `botReply` message with the same `requestId`) or a `bots_ask` call (DAEX
 *   MCP, waits for the answer and returns it). `scoutAskHandoff` turns the call,
 *   its reply and the scout's live status into one state for a handoff card.
 * - The receiver's side: a message another chat, scout or the CTO sent
 *   (`sentBy`, `agentRelay`). `readChatProvenance` says who sent it and where
 *   it lives, for a "Asked by …" line with a way back to that thread.
 *
 * Everything here reads what the host already stamped on the transcript, so a
 * reload, a reconnect or a replay draws the same card: nothing is kept on the
 * side, and nothing here sends or polls anything.
 *
 * Pure: no React. The iOS app follows the same rules (`WorkChatHandoff.swift`).
 */
import { parseForeignCallerSessionId } from "./runtimeClientNames";
import { isBotId } from "./types/bots";

/* ── The sender note an agent reads ── */

/**
 * The first words of the note DAEX puts above a message another agent sent
 * (`agentRelayNote.ts` in main). The agent reads it; a person never should.
 */
export const MESSAGE_SOURCE_NOTE_PREFIXES = [
  "DAEX note: another agent sent this message, not the person in this chat.",
  "DAEX note: this message came through DAEX from a terminal",
  "DAEX note: sent through DAEX MCP by",
  "DAEX note: the CTO chat sent this message",
  "DAEX note: a question from",
  // What older builds wrote; stored texts keep it.
  "ADE note: another agent sent this message, not the person in this chat.",
  "ADE note: this message came through ADE from a terminal",
] as const;

/**
 * The text without the sender note at its start. A note is one paragraph;
 * more than one is never written, but a text that has one is never given a
 * second, so at most a few are taken off.
 */
export function withoutMessageSourceNote(text: string): string {
  let rest = text;
  for (let count = 0; count < 3; count += 1) {
    if (!MESSAGE_SOURCE_NOTE_PREFIXES.some((prefix) => rest.startsWith(prefix))) return rest;
    const end = rest.indexOf("\n\n");
    if (end === -1) return rest;
    rest = rest.slice(end + 2).trimStart();
  }
  return rest;
}

/* ── The asker's side ── */

export type ScoutAskTool = "askBot" | "bots_ask";

const SCOUT_ASK_TOOLS: ReadonlySet<string> = new Set<ScoutAskTool>(["askBot", "bots_ask"]);

/** A tool (by base name, `ctoToolBaseName`) that asks a scout. */
export function isScoutAskTool(baseName: string): baseName is ScoutAskTool {
  return SCOUT_ASK_TOOLS.has(baseName);
}

/** What an ask call says, read from its args and (once it returned) its result. */
export type ScoutAskCall = {
  tool: ScoutAskTool;
  /** The scout as the call named it: an id, or a name. */
  botRef: string | null;
  /** The scout's id once known (the args named it by id, or the result did). */
  botId: string | null;
  /** The scout's name as the result gave it (`bots_ask`). */
  botName: string | null;
  question: string;
  /** `askBot`: the id its reply comes back under. */
  requestId: string | null;
  /** `askBot`: `queued_cloud` when the scout's DAEX Cloud computer was resting. */
  delivery: "live" | "queued_cloud" | null;
  /** `bots_ask`: how its wait ended. */
  waitState: "answered" | "timed_out" | "refused" | null;
  /** `bots_ask`: the answer it waited for. */
  answer: string | null;
  /** Why the call did not go (`success: false`, a refusal, a tool error). */
  error: string | null;
};

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function rec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Tool results arrive as objects, JSON text, or MCP text blocks (bare or in `{ content }`). */
export function toolResultRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return toolResultRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  const blocks = Array.isArray(value) ? value : Array.isArray(rec(value)?.content) ? rec(value)!.content as unknown[] : null;
  if (blocks) {
    const text = rec(blocks.find((part) => rec(part)?.type === "text"))?.text;
    const inner = typeof text === "string" ? toolResultRecord(text) : null;
    if (inner || Array.isArray(value)) return inner;
  }
  return rec(value);
}

/** Reads an ask call; null when the tool is not one. `failed`: the tool row itself failed. */
export function readScoutAskCall(baseName: string, args: unknown, result: unknown, failed: boolean): ScoutAskCall | null {
  if (!isScoutAskTool(baseName)) return null;
  const input = rec(args) ?? {};
  const botRef = str(baseName === "askBot" ? input.botId : input.bot) ?? str(input.botId) ?? str(input.bot);
  const output = toolResultRecord(result);
  const resultBotId = str(output?.botId);
  const call: ScoutAskCall = {
    tool: baseName,
    botRef,
    botId: resultBotId ?? (botRef && isBotId(botRef) ? botRef : null),
    botName: str(output?.name),
    question: str(input.text) ?? "",
    requestId: str(output?.requestId),
    delivery: output?.delivery === "queued_cloud" ? "queued_cloud" : output?.delivery === "live" ? "live" : null,
    waitState: output?.state === "answered" || output?.state === "timed_out" || output?.state === "refused" ? output.state : null,
    answer: str(output?.answer),
    error: null,
  };
  if (output?.success === false || call.waitState === "refused") {
    call.error = str(output?.error) ?? str(output?.message) ?? "The scout could not take it.";
  } else if (failed) {
    call.error = str(output?.error) ?? str(output?.message) ?? (typeof result === "string" ? str(result) : null) ?? "The ask did not go.";
  }
  return call;
}

/** A scout's answer to an ask, as the asking chat got it (`metadata.botReply`). */
export type ScoutAskReply = {
  requestId: string;
  outcome: "answered" | "no_reply" | "failed";
  /** The answer alone, without the host's "X answered your ask:" lead. */
  text: string;
  at: string | null;
};

/** The host's lead on a delivered answer (`botAskRelay` `buildWake`). */
const ANSWER_LEAD = /^[^\n]{0,200} answered your ask:\r?\n\r?\n/;

/** The answer from a `botReply` message's text. */
export function scoutReplyAnswerText(text: string): string {
  return text.replace(ANSWER_LEAD, "").trim();
}

/**
 * The replies a transcript holds, by request id. A repeat of the same reply
 * (a replay, a second delivery) keeps the newest, so a card never shows two.
 */
export function readScoutAskReplies(
  events: Iterable<{ timestamp?: string | null; event: { type: string; text?: unknown; metadata?: unknown } }>,
): Map<string, ScoutAskReply> {
  const replies = new Map<string, ScoutAskReply>();
  for (const { timestamp, event } of events) {
    if (event.type !== "user_message") continue;
    const reply = rec(rec(event.metadata)?.botReply);
    const requestId = str(reply?.requestId);
    if (!reply || !requestId) continue;
    const outcome = reply.outcome === "failed" || reply.outcome === "no_reply" ? reply.outcome : "answered";
    replies.set(requestId, {
      requestId,
      outcome,
      text: typeof event.text === "string" ? scoutReplyAnswerText(event.text) : "",
      at: timestamp ?? null,
    });
  }
  return replies;
}

export type ScoutHandoffState =
  /** The call is on its way. */
  | "sending"
  /** Its DAEX Cloud computer was resting and is waking. */
  | "waking"
  /** Taken; the scout is on it, or the answer is on its way. */
  | "working"
  /** The scout waits on the person: nothing comes back until they answer it. */
  | "needs_you"
  | "replied"
  | "no_reply"
  /** It was taken, but the scout's turn failed. */
  | "failed"
  /** It never went: refused, or the call failed. */
  | "not_sent";

export type ScoutHandoff = {
  state: ScoutHandoffState;
  /** The answer, when it came. */
  answer: string | null;
  /** One plain line on why, for `failed` / `not_sent`, or a note on a long wait. */
  reason: string | null;
  /** What the scout is doing now, from its status (`working` only). */
  activity: string | null;
};

/** The scout's live status as the account registry has it (`BotStatus`). */
export type ScoutLiveStatus = { working: boolean; needsYou: boolean; activity: string | null } | null;

/**
 * One ask's state. `running`: the tool row has not returned yet. `reply`:
 * its `botReply`, when it came. `live`: the asked scout's status now; it only
 * colours an ask still waiting, and a finished ask never reads it.
 */
export function scoutAskHandoff(
  call: ScoutAskCall,
  running: boolean,
  reply: ScoutAskReply | null,
  live: ScoutLiveStatus,
): ScoutHandoff {
  const none = { answer: null, reason: null, activity: null };
  if (call.error) return { ...none, state: "not_sent", reason: call.error };
  if (call.tool === "bots_ask" && !running) {
    if (call.waitState === "answered") {
      return call.answer ? { ...none, state: "replied", answer: call.answer } : { ...none, state: "no_reply" };
    }
    // Stopped waiting; the scout carries on and answers in its own thread.
  }
  if (reply) {
    if (reply.outcome === "failed") return { ...none, state: "failed", reason: "Its turn failed before it answered." };
    if (reply.outcome === "no_reply" || !reply.text) return { ...none, state: "no_reply" };
    return { ...none, state: "replied", answer: reply.text };
  }
  if (running && call.tool === "askBot") return { ...none, state: "sending" };
  const waitNote = call.tool === "bots_ask" && call.waitState === "timed_out"
    ? "Stopped waiting after 10 minutes; its answer will be in its thread."
    : null;
  if (live?.needsYou) return { ...none, state: "needs_you", reason: waitNote };
  if (live?.working) return { ...none, state: "working", reason: waitNote, activity: live.activity?.trim() || null };
  if (call.delivery === "queued_cloud") return { ...none, state: "waking", reason: waitNote };
  return { ...none, state: "working", reason: waitNote };
}

/* ── The receiver's side ── */

export type ChatProvenanceSource = "bot" | "chat" | "cto" | "agent" | "terminal";

/**
 * Who sent a message that did not come from the person in this chat.
 * `remote`: the sender's thread is on another computer (`machineKey` or
 * `deviceId` names it, for its name), so it cannot be opened from here.
 */
export type ChatProvenance = {
  source: ChatProvenanceSource;
  verb: "Asked by" | "Sent by";
  /** The sender's name or title; null when it sent none. */
  name: string | null;
  botId: string | null;
  /** The sender's thread on its own computer. */
  sessionId: string | null;
  remote: { machineKey: string | null; deviceId: string | null } | null;
};

/**
 * Who sent a `user_message`, from what the host stamped on it. `thisMachineKey`:
 * this computer's account key, when known; a chat ask from another key is
 * remote. Null for the person's own message and for a scout's answer to this
 * chat's ask (that row is the answer, drawn as the scout already).
 */
export function readChatProvenance(metadata: unknown, thisMachineKey: string | null): ChatProvenance | null {
  const meta = rec(metadata);
  if (!meta || meta.botReply) return null;
  const relay = rec(meta.agentRelay);
  const from = str(relay?.fromSessionId);
  if (relay && from) {
    const foreign = parseForeignCallerSessionId(from);
    if (foreign && !foreign.chatSessionId) {
      return { source: "terminal", verb: "Sent by", name: null, botId: null, sessionId: null, remote: { machineKey: null, deviceId: foreign.peerDeviceId } };
    }
    return {
      source: "agent",
      verb: "Sent by",
      name: str(relay.fromTitle),
      botId: null,
      sessionId: foreign ? foreign.chatSessionId : from,
      remote: foreign ? { machineKey: null, deviceId: foreign.peerDeviceId } : null,
    };
  }
  const sentBy = rec(meta.sentBy);
  if (!sentBy) return null;
  if (sentBy.kind === "bot") {
    const botId = str(sentBy.botId);
    if (!botId) return null;
    return { source: "bot", verb: "Asked by", name: str(sentBy.name), botId, sessionId: str(sentBy.sessionId), remote: null };
  }
  if (sentBy.kind === "chat") {
    const sessionId = str(sentBy.sessionId);
    const machineKey = str(sentBy.machineKey);
    const remote = machineKey && thisMachineKey && machineKey !== thisMachineKey ? { machineKey, deviceId: null } : null;
    if (!sessionId) return { source: "terminal", verb: "Asked by", name: null, botId: null, sessionId: null, remote };
    return { source: "chat", verb: "Asked by", name: str(sentBy.title), botId: null, sessionId, remote };
  }
  if (sentBy.kind === "cto") {
    return { source: "cto", verb: "Sent by", name: null, botId: null, sessionId: str(sentBy.sessionId), remote: null };
  }
  return null;
}

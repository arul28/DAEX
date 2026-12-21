import type { AgentChatEvent, AgentChatEventEnvelope } from "./types/chat";

const TURN_WORK_EVENT_TYPES = new Set<AgentChatEvent["type"]>([
  "tool_call",
  "tool_result",
  "command",
  "file_change",
  "web_search",
]);

function importedTurnEnd(last: AgentChatEventEnvelope, turnId: string): AgentChatEventEnvelope {
  return {
    sessionId: last.sessionId,
    timestamp: last.timestamp,
    event: { type: "done", turnId, status: "completed" },
    ...(last.provenance ? { provenance: { ...last.provenance, messageId: undefined, role: null } } : {}),
  };
}

const RECOVERED_HISTORY_END = "recovered-history-end:";

/**
 * A recovered chat's history: the boundaries below, and always one at the end.
 * Such a chat can get a parent, now or later. Without a `done`, its old last
 * turn reads as unfinished, and a delete would report it to that parent as stopped.
 */
export function withRecoveredHistoryEnd(envelopes: AgentChatEventEnvelope[]): AgentChatEventEnvelope[] {
  const out = withImportedTurnBoundaries(envelopes);
  const body = out.at(-1)?.event.type === "done" ? out.slice(0, -1) : out;
  const last = body.at(-1);
  return last ? [...body, importedTurnEnd(last, `${RECOVERED_HISTORY_END}${last.timestamp}`)] : out;
}

/** True while a recovered chat has done nothing since: its history still ends where the recovery ended it. */
export function restsOnRecoveredHistory(history: readonly AgentChatEventEnvelope[]): boolean {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const event = history[index]!.event;
    if (event.type === "user_message") return false;
    if (event.type === "done") return event.turnId?.startsWith(RECOVERED_HISTORY_END) === true;
  }
  return false;
}

/**
 * Closes each imported turn that did tool work with a `done` event.
 *
 * ADE's transcript never shows finished tool calls as rows of their own: it
 * lists them in the turn's `done` summary. A provider transcript has no such
 * boundary, so without this every imported tool call was invisible — in the
 * import preview and in the imported chat alike. A turn with only text gets no
 * boundary, so plain conversations stay as they were. Input that already
 * carries `done` events is returned unchanged.
 */
export function withImportedTurnBoundaries(
  envelopes: AgentChatEventEnvelope[],
): AgentChatEventEnvelope[] {
  if (envelopes.some((envelope) => envelope.event.type === "done")) return envelopes;
  const out: AgentChatEventEnvelope[] = [];
  let lastContent: AgentChatEventEnvelope | null = null;
  let turnHasWork = false;
  const closeTurn = () => {
    if (lastContent && turnHasWork) {
      out.push(importedTurnEnd(lastContent, `imported-turn:${lastContent.timestamp}:${out.length}`));
    }
    lastContent = null;
    turnHasWork = false;
  };
  for (const envelope of envelopes) {
    if (envelope.event.type === "user_message") closeTurn();
    out.push(envelope);
    if (envelope.event.type === "user_message" || envelope.event.type === "system_notice") continue;
    lastContent = envelope;
    if (TURN_WORK_EVENT_TYPES.has(envelope.event.type)) turnHasWork = true;
  }
  closeTurn();
  return out;
}

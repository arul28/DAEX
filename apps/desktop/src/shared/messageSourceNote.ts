/**
 * The first words of the note DAEX puts above a message that did not come
 * straight from the person in a chat (`messageSourceNote` in main's
 * `agentRelayNote.ts` writes it). The agent reads it; a person never should,
 * so the transcript drops it (`withoutMessageSourceNote`).
 */
export const MESSAGE_SOURCE_NOTE = {
  agentRelay: "DAEX note: another agent sent this message, not the person in this chat.",
  terminal: "DAEX note: this message came through DAEX from a terminal",
  mcp: "DAEX note: sent through DAEX MCP by",
  cto: "DAEX note: the CTO chat sent this message",
  ask: "DAEX note: a question from",
  phoneText: "DAEX note: the person sent this by text from their phone.",
} as const;

/** What older builds wrote; stored texts keep it. */
const LEGACY_MESSAGE_SOURCE_NOTE_PREFIXES = [
  "ADE note: another agent sent this message, not the person in this chat.",
  "ADE note: this message came through ADE from a terminal",
] as const;

const NOTE_PREFIXES: readonly string[] = [...Object.values(MESSAGE_SOURCE_NOTE), ...LEGACY_MESSAGE_SOURCE_NOTE_PREFIXES];

/**
 * The host marked the message as another sender's (`messageSourceNote` reads
 * the same fields), or as sent by text, so it may carry a note. What the
 * person typed in the chat never does.
 */
export function hasMessageSource(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const fields = metadata as Record<string, unknown>;
  if (fields.agentRelay || fields.remoteMcp || fields.sentBy || fields.botReply || fields.phoneText) return true;
  // A message DAEX passed on to a chat that moved to another machine carries
  // its sender's note in the text, since the metadata naming them stayed on
  // the copy it left.
  const continuation = fields.hostContinuation && typeof fields.hostContinuation === "object"
    ? fields.hostContinuation as Record<string, unknown>
    : null;
  return continuation?.reason === "chat_wait" || continuation?.reason === "automation_message";
}

/**
 * The text without the sender note at its start. A note is one paragraph;
 * more than one is never written, but a text that has one is never given a
 * second, so at most a few are taken off. A rerun sends the stored text again,
 * which carries the note the first send added.
 */
export function withoutMessageSourceNote(text: string): string {
  let rest = text;
  for (let count = 0; count < 3; count += 1) {
    if (!NOTE_PREFIXES.some((prefix) => rest.startsWith(prefix))) return rest;
    const end = rest.indexOf("\n\n");
    if (end === -1) return rest;
    rest = rest.slice(end + 2).trimStart();
  }
  return rest;
}

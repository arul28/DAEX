import { normalizeCodexVoicePreferences } from "../../../../desktop/src/shared/codexVoice";
import type {
  AgentChatGeminiVoiceTranscriptLine,
  AgentChatVoiceEndReason,
  VoiceSurfaceKind,
} from "../../../../desktop/src/shared/types/chat";

const MAX_VOICE_PAYLOAD_BYTES = 128 * 1024;
const VALID_SURFACES = new Set<string>(["browser", "ios", "android", "app_control"]);
const VALID_END_REASONS = new Set<string>([
  "user",
  "voice",
  "idle_timeout",
  "ceiling_timeout",
  "system_sleep",
  "error",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function assertVoicePayloadSize(payload: Record<string, unknown>): void {
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_VOICE_PAYLOAD_BYTES) {
    throw new Error("Invalid voice request.");
  }
}

export function requireVoiceText(value: unknown, max = 256): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error("Missing voice parameter.");
  if (text.length > max) throw new Error("Invalid voice parameter.");
  return text;
}

export function parseVoiceTranscriptLines(
  lines: unknown,
): AgentChatGeminiVoiceTranscriptLine[] | undefined {
  if (lines == null) return undefined;
  if (!Array.isArray(lines) || lines.length > 128) throw new Error("Invalid voice transcript.");
  return lines.map((line) => {
    if (
      !isPlainRecord(line)
      || (line.role !== "user" && line.role !== "assistant")
      || typeof line.text !== "string"
      || line.text.length > 16_384
      || (line.seq !== undefined && (typeof line.seq !== "number" || !Number.isSafeInteger(line.seq) || line.seq < 0))
    ) {
      throw new Error("Invalid voice transcript line.");
    }
    return { role: line.role, text: line.text, seq: line.seq };
  });
}

export function parseVoiceEndFields(
  payload: Record<string, unknown>,
): { endReason?: AgentChatVoiceEndReason; error: string | null } {
  const { endReason } = payload;
  if (endReason != null && (typeof endReason !== "string" || !VALID_END_REASONS.has(endReason))) {
    throw new Error("Invalid voice stop reason.");
  }
  // Never fail a hang-up over a long or blank error string from a client/provider.
  const rawError = typeof payload.error === "string" ? payload.error.trim() : "";
  return {
    endReason: (endReason as AgentChatVoiceEndReason | undefined) ?? undefined,
    error: rawError ? rawError.slice(0, 1024) : null,
  };
}

export function parseStartGeminiVoiceArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  const openSurfaces = Array.isArray(payload.openSurfaces)
    ? payload.openSurfaces.filter((item): item is VoiceSurfaceKind => typeof item === "string" && VALID_SURFACES.has(item)).slice(0, 4)
    : [];
  return {
    sessionId,
    openSurfaces,
    preferences: normalizeCodexVoicePreferences(payload.preferences),
    fallbackFrom: payload.fallbackFrom === "codex" ? ("codex" as const) : null,
    timeZone: typeof payload.timeZone === "string" && payload.timeZone.length <= 64 ? payload.timeZone : undefined,
  };
}

export function parseExecuteGeminiVoiceToolArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  const input = payload.arguments ?? {};
  if (!isPlainRecord(input) || Buffer.byteLength(JSON.stringify(input)) > 32_768) {
    throw new Error("Invalid voice tool arguments.");
  }
  return {
    sessionId,
    token: requireVoiceText(payload.token),
    callId: requireVoiceText(payload.callId),
    name: requireVoiceText(payload.name, 128),
    arguments: input,
  };
}

export function parseSyncGeminiVoiceArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  const seq = payload.ackOutboundSeq;
  return {
    sessionId,
    token: requireVoiceText(payload.token),
    transcriptLines: parseVoiceTranscriptLines(payload.transcriptLines),
    ackOutboundSeq: typeof seq === "number" && Number.isSafeInteger(seq) ? seq : undefined,
    // Not `requireVoiceText`: a blank one is real. It says the person is talking before any words exist.
    userSpokeText: typeof payload.userSpokeText === "string" && payload.userSpokeText.length <= 16_384
      ? payload.userSpokeText
      : undefined,
    modelSpoke: payload.modelSpoke === true,
  };
}

export function parseStopGeminiVoiceArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  return {
    sessionId,
    token: requireVoiceText(payload.token),
    transcriptLines: parseVoiceTranscriptLines(payload.transcriptLines),
    ...parseVoiceEndFields(payload),
  };
}

export function parseStartCodexRealtimeArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  // Never trimmed: OpenAI rejects an offer that lost its last CRLF.
  const { sdp } = payload;
  if (typeof sdp !== "string" || !sdp.trim() || sdp.length > 64 * 1024) {
    throw new Error("Invalid voice offer.");
  }
  return {
    sessionId,
    sdp,
    preferences: normalizeCodexVoicePreferences(payload.preferences),
    fallbackFrom: payload.fallbackFrom === "daex" ? ("daex" as const) : null,
  };
}

export function parseCodexRealtimeStateArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  return { sessionId, token: requireVoiceText(payload.token) };
}

export function parseStopCodexRealtimeArgs(sessionId: string, payload: Record<string, unknown>) {
  assertVoicePayloadSize(payload);
  // Always by token: a late hang-up must never end the call that replaced this one.
  return {
    sessionId,
    token: requireVoiceText(payload.token),
    ...parseVoiceEndFields(payload),
  };
}

import fs from "node:fs";
import type {
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatImportProvider,
  AgentChatTextPhase,
  CodexWebSearchResult,
  ExternalSessionProvider,
} from "../../../shared/types";
import { cleanExternalSessionUserText, isClaudeRequestLogRecord } from "../externalSessions/discoveryUtils";
import { codexImageGenerationRefFields } from "../../../shared/codexImageGeneration";
import { importProviderLabel } from "../../../shared/externalSessionPolicy";
import { claudeAgentReports, claudeSessionTree, isClaudeInterruptMarker } from "./claudeImportRecords";
import { dropLeftBranches } from "./sessionEntryChain";

const DEFAULT_MAX_IMPORTED_EVENTS = 2000;
export const MAX_IMPORT_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
/** Reject epoch-0 / pre-era bogus values; no external agent chat predates 2000-01-01. */
const MIN_VALID_IMPORT_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
/**
 * Small clock skew above `importedAt` clamps to `importedAt`; timestamps far in
 * the future are treated as corrupt so fallback sources can still supply real times.
 */
const MAX_IMPORT_FUTURE_SKEW_MS = 5 * 60_000;

export type ExternalImportTimestampRange = {
  earliestMs: number | null;
  latestMs: number | null;
};

export type ResolvedExternalImportTimestamps = {
  startedAt: string;
  lastActivityAt: string;
  /** True when `lastActivityAt` is strictly earlier than `importedAt`. */
  preservedActivity: boolean;
};

function rawExternalTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.floor(value > 10_000_000_000 ? value : value * 1000);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? Math.floor(parsed) : null;
  }
  return null;
}

/**
 * Parse a candidate source timestamp for an external chat import.
 * Rejects missing, non-finite, pre-2000, and wildly future timestamps; clamps
 * small positive clock skew to `importedAtMs` so an imported chat never pins
 * above future Work.
 */
export function parseValidExternalImportTimestampMs(
  value: unknown,
  importedAtMs: number,
): number | null {
  const rawMs = rawExternalTimestampMs(value);
  if (rawMs == null) return null;
  if (rawMs < MIN_VALID_IMPORT_TIMESTAMP_MS) return null;
  if (rawMs > importedAtMs + MAX_IMPORT_FUTURE_SKEW_MS) return null;
  return Math.min(rawMs, importedAtMs);
}

function noteRangeTimestamp(range: ExternalImportTimestampRange, ms: number | null): void {
  if (ms == null) return;
  if (range.earliestMs == null || ms < range.earliestMs) range.earliestMs = ms;
  if (range.latestMs == null || ms > range.latestMs) range.latestMs = ms;
}

function parseClaudeLineTimestampMs(line: string, importedAtMs: number): number | null {
  const record = parseJsonObject(line);
  if (!record || isClaudeRequestLogRecord(record)) return null;
  const message = isRecord(record.message) ? record.message : null;
  const raw = record.timestamp ?? record.createdAt ?? record.created_at ?? message?.timestamp;
  return parseValidExternalImportTimestampMs(raw, importedAtMs);
}

/**
 * Scan only from the front and back of a Claude JSONL transcript so huge files
 * (up to 32 MB) pay O(1) JSON parses instead of reparsing every middle line.
 */
export function extractExternalImportTimestampRangeFromClaudeLines(
  lines: readonly string[],
  importedAtMs: number,
): ExternalImportTimestampRange {
  let firstMs: number | null = null;
  let firstIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const ms = parseClaudeLineTimestampMs(lines[i]!, importedAtMs);
    if (ms != null) {
      firstMs = ms;
      firstIndex = i;
      break;
    }
  }
  if (firstMs == null) return { earliestMs: null, latestMs: null };

  let lastMs = firstMs;
  for (let i = lines.length - 1; i > firstIndex; i -= 1) {
    const ms = parseClaudeLineTimestampMs(lines[i]!, importedAtMs);
    if (ms != null) {
      lastMs = ms;
      break;
    }
  }
  return {
    earliestMs: Math.min(firstMs, lastMs),
    latestMs: Math.max(firstMs, lastMs),
  };
}

/** True when both source timestamps are already valid and ordered, avoiding extra content scans. */
function hasCompleteSourceTimestamps(
  sourceCreatedAt: unknown,
  sourceLastActivityAt: unknown,
  importedAtMs: number,
): boolean {
  const created = parseValidExternalImportTimestampMs(sourceCreatedAt, importedAtMs);
  const last = parseValidExternalImportTimestampMs(sourceLastActivityAt, importedAtMs);
  return created != null && last != null && created <= last;
}

export function extractExternalImportTimestampRangeFromCodexTurns(
  turns: readonly unknown[],
  importedAtMs: number,
): ExternalImportTimestampRange {
  const range: ExternalImportTimestampRange = { earliestMs: null, latestMs: null };
  for (const turn of turns) {
    if (!isRecord(turn)) continue;
    for (const candidate of [
      turn.startedAt,
      turn.createdAt,
      turn.created_at,
      turn.updatedAt,
      turn.updated_at,
      turn.completedAt,
      turn.completed_at,
    ]) {
      noteRangeTimestamp(range, parseValidExternalImportTimestampMs(candidate, importedAtMs));
    }
    const items = Array.isArray(turn.items)
      ? turn.items
      : Array.isArray(turn.events)
        ? turn.events
        : Array.isArray(turn.messages)
          ? turn.messages
          : [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      for (const candidate of [
        item.timestamp,
        item.createdAt,
        item.created_at,
        item.updatedAt,
        item.updated_at,
        item.completedAt,
        item.completed_at,
      ]) {
        noteRangeTimestamp(range, parseValidExternalImportTimestampMs(candidate, importedAtMs));
      }
    }
  }
  return range;
}

/**
 * Extract genuine historical timestamps from converted import envelopes.
 * Skips `system_notice` rows and timestamps `>= importedAtMs` (which converters
 * synthesize as `importedAt + index` when source records carry no timestamps).
 */
export function extractExternalImportTimestampRangeFromEnvelopes(
  envelopes: readonly AgentChatEventEnvelope[],
  importedAtMs: number,
): ExternalImportTimestampRange {
  const range: ExternalImportTimestampRange = { earliestMs: null, latestMs: null };
  for (const envelope of envelopes) {
    if (envelope.event.type === "system_notice") continue;
    const rawMs = rawExternalTimestampMs(envelope.timestamp);
    if (rawMs == null || rawMs < MIN_VALID_IMPORT_TIMESTAMP_MS || rawMs >= importedAtMs) continue;
    noteRangeTimestamp(range, rawMs);
  }
  return range;
}

/**
 * Resolve safe `(startedAt, lastActivityAt)` for an external chat import so
 * historical imports keep their original activity ordering without crowding out
 * recent Work. Guarantees `startedAt <= lastActivityAt <= importedAt`.
 */
export function resolveExternalImportTimestamps(input: {
  importedAtMs: number;
  sourceCreatedAt?: unknown;
  sourceLastActivityAt?: unknown;
  /** Reads the dates inside the history. Runs only when the source's own dates do not settle both ends. */
  readContentRange?: () => ExternalImportTimestampRange;
}): ResolvedExternalImportTimestamps {
  const importedAtMs = Number.isFinite(input.importedAtMs) ? Math.floor(input.importedAtMs) : Date.now();
  const range = hasCompleteSourceTimestamps(input.sourceCreatedAt, input.sourceLastActivityAt, importedAtMs)
    ? undefined
    : input.readContentRange?.();
  const sourceCreated = parseValidExternalImportTimestampMs(input.sourceCreatedAt, importedAtMs);
  const sourceLast = parseValidExternalImportTimestampMs(input.sourceLastActivityAt, importedAtMs);
  const contentEarliest = parseValidExternalImportTimestampMs(range?.earliestMs, importedAtMs);
  const contentLatest = parseValidExternalImportTimestampMs(range?.latestMs, importedAtMs);

  const resolvedLastMs = sourceLast ?? contentLatest ?? sourceCreated ?? importedAtMs;
  const resolvedStartMs = sourceCreated != null && sourceCreated <= resolvedLastMs
    ? sourceCreated
    : contentEarliest != null && contentEarliest <= resolvedLastMs
      ? contentEarliest
      : resolvedLastMs;

  return {
    startedAt: new Date(resolvedStartMs).toISOString(),
    lastActivityAt: new Date(resolvedLastMs).toISOString(),
    preservedActivity: resolvedLastMs < importedAtMs,
  };
}

export type ExternalChatHistoryImportOptions = {
  sessionId: string;
  /** Named in the "Imported from {provider}" notice. */
  provider: AgentChatImportProvider | ExternalSessionProvider;
  externalSessionId: string;
  importedAt?: number;
  maxEvents?: number;
  laneId?: string | null;
  transcriptBytesTruncated?: boolean;
  transcriptByteLimit?: number;
};

export type TailLinesReadResult = {
  lines: string[];
  truncated: boolean;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value : null;
}

function normalizeCodexWebSearchResults(value: unknown): { results: CodexWebSearchResult[]; total: number } | null {
  const MAX = 8;
  if (!Array.isArray(value)) return null;
  const results: CodexWebSearchResult[] = [];
  let total = 0;
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const url = stringOrNull(entry.url ?? entry.link)?.trim() ?? null;
    const title = stringOrNull(entry.title)?.trim() ?? null;
    const snippet = stringOrNull(entry.snippet ?? entry.text ?? entry.description)?.trim() ?? null;
    if (!url && !title) continue;
    total += 1;
    if (results.length >= MAX) continue;
    results.push({
      ...(url ? { url } : {}),
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
    });
  }
  return total > 0 ? { results, total } : null;
}

function timestampFrom(value: unknown, fallbackMs: number): string {
  if (typeof value === "string" && value.trim().length) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 10_000_000_000 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
}

export function readTailLines(
  filePath: string,
  maxBytes = MAX_IMPORT_TRANSCRIPT_BYTES,
): TailLinesReadResult {
  const limit = Math.max(1, Math.floor(maxBytes));
  const stat = fs.statSync(filePath);
  if (stat.size <= limit) {
    return { lines: nonEmptyLines(fs.readFileSync(filePath, "utf8")), truncated: false };
  }

  const offset = stat.size - limit;
  const buffer = Buffer.allocUnsafe(limit);
  const fd = fs.openSync(filePath, "r");
  try {
    const bytesRead = fs.readSync(fd, buffer, 0, limit, offset);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/u);
    lines.shift();
    return { lines: lines.filter((line) => line.trim().length > 0), truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A session id short enough for a notice. A prefixed id (OpenCode's `ses_…`)
 * begins with a time stamp that sessions made close together share, so its
 * end is what tells them apart; any other id keeps its first 8 characters.
 */
export function shortExternalSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (trimmed.length <= 12) return trimmed;
  const prefix = /^[A-Za-z]{2,8}_/.exec(trimmed)?.[0];
  if (prefix) return `${prefix}…${trimmed.slice(-8)}`;
  return trimmed.slice(0, 8);
}

/**
 * The notice heading an imported history: the agent's own name and which of
 * its sessions. It says "session", not "CLI": the copy may come from the
 * agent's CLI, its app, or a DAEX chat that ran on it.
 */
export function externalImportNoticeText(provider: ExternalSessionProvider, externalSessionId: string): string {
  return `Imported from ${importProviderLabel(provider)} (session ${shortExternalSessionId(externalSessionId)})`;
}

/** True for that notice, including the wording older imports saved ("Session imported from … CLI"). */
export function isExternalImportNotice(message: string): boolean {
  return message.startsWith("Imported from ") || message.startsWith("Session imported from ");
}

/** What a chat brought back from Settings › Recently deleted says instead. */
export const REOPENED_FROM_RECENTLY_DELETED = "Reopened from Recently deleted";

function parseJsonObject(line: string): JsonRecord | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function maybeParseJson(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function contentBlockText(block: unknown): string {
  if (typeof block === "string") return block;
  if (!isRecord(block)) return "";
  const type = stringOrNull(block.type)?.toLowerCase() ?? "";
  if (type === "text" || type === "output_text" || type === "input_text") {
    return stringOrNull(block.text) ?? "";
  }
  if (typeof block.text === "string") return block.text;
  if (typeof block.content === "string") return block.content;
  if (Array.isArray(block.content)) return contentToText(block.content);
  if (type === "image" || type === "input_image" || type === "local_image" || type === "localimage") return "[Image attachment]";
  if (type === "document" || type === "input_file") return "[File attachment]";
  return "";
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(contentBlockText)
      .filter((part) => part.trim().length > 0)
      .join("\n")
      .trim();
  }
  if (isRecord(content)) {
    return contentBlockText(content);
  }
  return "";
}

function stringifyResult(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const text = contentToText(value);
    return text || value;
  }
  return value ?? "";
}

function importedRoleForEvent(event: AgentChatEvent): NonNullable<AgentChatEventEnvelope["provenance"]>["role"] {
  if (event.type === "user_message") return "user";
  if (event.type === "text") return "agent";
  return null;
}

/** One imported-history envelope, stamped with the import provenance. */
export function externalImportEnvelope(
  event: AgentChatEvent,
  options: ExternalChatHistoryImportOptions,
  timestamp: string,
  messageId?: string | null,
): AgentChatEventEnvelope {
  return {
    sessionId: options.sessionId,
    timestamp,
    event,
    provenance: {
      ...(messageId ? { messageId } : {}),
      role: importedRoleForEvent(event),
      targetKind: "external_import",
      sourceSessionId: options.externalSessionId,
      laneId: options.laneId ?? null,
    },
  };
}

function systemNoticeEnvelope(
  message: string,
  options: ExternalChatHistoryImportOptions,
  timestamp: string,
): AgentChatEventEnvelope {
  return externalImportEnvelope({
    type: "system_notice",
    noticeKind: "info",
    severity: "info",
    message,
  }, options, timestamp);
}

/** One line of a notice: an API error can carry its whole JSON body. */
export function clipNotice(text: string, max = 300): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function byteLimitLabel(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MB`;
  return `${bytes} bytes`;
}

/**
 * Content events plus the import notices ("Imported from …", byte and
 * event truncation), keeping only the newest `maxEvents` content events.
 */
export function finalizeExternalImportEvents(
  envelopes: AgentChatEventEnvelope[],
  options: ExternalChatHistoryImportOptions,
): AgentChatEventEnvelope[] {
  const importedAt = options.importedAt ?? Date.now();
  const maxContentEvents = Math.max(1, Math.floor(options.maxEvents ?? DEFAULT_MAX_IMPORTED_EVENTS));
  const omitted = Math.max(0, envelopes.length - maxContentEvents);
  const contentEvents = omitted > 0 ? envelopes.slice(-maxContentEvents) : envelopes;
  // The notices head the imported history, so they are timed just before its
  // first event: a transcript ordered by time put an import-time notice below
  // the whole conversation.
  const firstContentMs = Date.parse(contentEvents[0]?.timestamp ?? "");
  const noticeBaseMs = Number.isFinite(firstContentMs) ? firstContentMs - 10 : importedAt;
  let noticeOffset = 0;
  const noticeTimestamp = () => new Date(noticeBaseMs + noticeOffset++).toISOString();
  const notices = [
    systemNoticeEnvelope(
      externalImportNoticeText(options.provider, options.externalSessionId),
      options,
      noticeTimestamp(),
    ),
  ];
  if (options.transcriptBytesTruncated) {
    notices.push(systemNoticeEnvelope(
      `Imported: earlier transcript bytes truncated to the last ${byteLimitLabel(options.transcriptByteLimit ?? MAX_IMPORT_TRANSCRIPT_BYTES)}`,
      options,
      noticeTimestamp(),
    ));
  }
  if (omitted > 0) {
    notices.push(systemNoticeEnvelope(
      `Imported: ${omitted} earlier messages truncated`,
      options,
      noticeTimestamp(),
    ));
  }
  return [
    ...notices,
    ...contentEvents,
  ];
}

function sourceRecordTimestamp(record: JsonRecord, fallbackMs: number): string {
  const message = isRecord(record.message) ? record.message : null;
  return timestampFrom(
    record.timestamp ?? record.createdAt ?? record.created_at ?? message?.timestamp,
    fallbackMs,
  );
}

function sourceRecordId(record: JsonRecord, fallback: string): string {
  return stringOrNull(record.uuid)
    ?? stringOrNull(record.id)
    ?? stringOrNull(record.messageId)
    ?? stringOrNull(record.message_id)
    ?? fallback;
}

/** What the records before this one said: a result names its call only by id, a summary only follows its boundary. */
type ClaudeImportState = {
  toolNames: Map<string, string>;
  /** The newest compaction boundary whose summary has not come yet. */
  boundary: JsonRecord | null;
};

function claudeToolResultEvent(
  block: JsonRecord,
  fallbackItemId: string,
  state: ClaudeImportState,
): Extract<AgentChatEvent, { type: "tool_result" }> {
  const itemId = stringOrNull(block.tool_use_id)
    ?? stringOrNull(block.id)
    ?? fallbackItemId;
  return {
    type: "tool_result",
    tool: stringOrNull(block.name) ?? state.toolNames.get(itemId) ?? "tool",
    result: stringifyResult(block.content ?? block.result ?? block.output ?? ""),
    itemId,
    status: block.is_error === true || block.isError === true ? "failed" : "completed",
  };
}

function claudeToolCallEvent(block: JsonRecord, fallbackItemId: string): Extract<AgentChatEvent, { type: "tool_call" }> {
  const itemId = stringOrNull(block.id) ?? fallbackItemId;
  return {
    type: "tool_call",
    tool: stringOrNull(block.name) ?? stringOrNull(block.tool) ?? "tool",
    args: block.input ?? block.arguments ?? {},
    itemId,
  };
}

/** What a provider's log says about one compaction; the log's own values, unchecked. */
export type ImportedCompaction = {
  id?: unknown;
  manual?: boolean;
  preTokens?: unknown;
  postTokens?: unknown;
  summary?: unknown;
};

/** "Context compacted", with the summary the session went on from behind it. */
export function importedCompactionEvent(
  provider: ExternalSessionProvider,
  details: ImportedCompaction,
): Extract<AgentChatEvent, { type: "context_compact" }> {
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);
  const compactionId = stringOrNull(details.id);
  const summary = contentToText(details.summary).trim();
  return {
    type: "context_compact",
    trigger: details.manual ? "manual" : "auto",
    state: "completed",
    provider,
    detection: "provider",
    ...(count(details.preTokens) !== undefined ? { preTokens: count(details.preTokens) } : {}),
    ...(count(details.postTokens) !== undefined ? { postTokens: count(details.postTokens) } : {}),
    ...(compactionId ? { compactionId } : {}),
    ...(summary ? { summary } : {}),
  };
}

function claudeCompactionEvent(boundary: JsonRecord | null, summary: string | null): AgentChatEvent {
  const metadata = isRecord(boundary?.compactMetadata) ? boundary.compactMetadata : {};
  return importedCompactionEvent("claude", {
    id: boundary?.uuid,
    manual: metadata.trigger === "manual",
    preTokens: metadata.preTokens,
    postTokens: metadata.postTokens,
    summary,
  });
}

function claudeRecordToEvents(
  record: JsonRecord,
  options: ExternalChatHistoryImportOptions,
  index: number,
  state: ClaudeImportState,
  fallbackMs?: number,
): AgentChatEventEnvelope[] {
  if (isClaudeRequestLogRecord(record)) return [];
  const attachment = isRecord(record.attachment) ? record.attachment : null;
  // A message that reached Claude while it worked is an attachment, not a
  // user record, yet the person (or another agent) wrote it all the same.
  const queued = record.type === "attachment" && attachment?.type === "queued_command" ? attachment : null;
  const message = queued
    ? { role: "user", content: queued.prompt }
    : isRecord(record.message) ? record.message : record;
  const role = stringOrNull(message.role) ?? stringOrNull(record.type) ?? "";
  const sourceId = sourceRecordId(record, `claude-import:${index}`);
  const timestamp = sourceRecordTimestamp(record, fallbackMs ?? (options.importedAt ?? Date.now()) + index);
  const content = message.content ?? record.content;
  const blocks = Array.isArray(content) ? content : [content];
  const out: AgentChatEventEnvelope[] = [];

  if (record.subtype === "compact_boundary") {
    state.boundary = record;
    return out;
  }
  // Droid keeps its summary on a record of its own.
  if (record.type === "compaction_state") {
    out.push(externalImportEnvelope(
      importedCompactionEvent("droid", { id: record.id, summary: record.summaryText }),
      options,
      timestamp,
      sourceId,
    ));
    return out;
  }
  if (record.isCompactSummary === true) {
    const boundary = state.boundary;
    state.boundary = null;
    // Claude can write the summary long before it compacts, so the divider
    // takes the time of the boundary.
    const at = boundary ? sourceRecordTimestamp(boundary, Date.parse(timestamp)) : timestamp;
    out.push(externalImportEnvelope(claudeCompactionEvent(boundary, contentToText(content)), options, at, sourceId));
    return out;
  }

  if (role === "user") {
    // A tool's result is never the person's words, whatever the text beside it is.
    blocks.forEach((block, blockIndex) => {
      if (!isRecord(block) || stringOrNull(block.type) !== "tool_result") return;
      const itemId = `${sourceId}:tool-result:${blockIndex}`;
      out.push(externalImportEnvelope(claudeToolResultEvent(block, itemId, state), options, timestamp, itemId));
    });
    const origin = queued ? queued.origin : record.origin;
    const reports = claudeAgentReports(origin, content);
    if (reports) {
      reports.forEach((report, reportIndex) => {
        // One card per report: an agent can report more than once.
        const taskId = `${report.agentId}:${sourceId}:${reportIndex}`;
        out.push(externalImportEnvelope({
          type: "subagent_result",
          taskId,
          provider: "claude",
          ...(report.name ? { label: report.name } : {}),
          ...(report.parentToolUseId ? { parentToolUseId: report.parentToolUseId } : {}),
          status: report.status,
          summary: report.text,
          taskType: "subagent",
        }, options, timestamp, taskId));
      });
      return out;
    }
    if (record.isMeta === true || queued?.isMeta === true) return out;
    // Droid marks what the person did not type: rows for the model only, and
    // its own messages to the person (a refused request, a hook).
    if (typeof message.visibility === "string") {
      const notice = message.visibility === "llm_only" ? "" : normalizeWhitespace(contentToText(content));
      if (notice) out.push(systemNoticeEnvelope(clipNotice(notice), options, timestamp));
      return out;
    }
    const textParts = blocks
      .filter((block) => !isRecord(block) || stringOrNull(block.type) !== "tool_result")
      .map(contentBlockText)
      .filter((text) => text.trim().length > 0);
    const text = cleanExternalSessionUserText(textParts.join("\n")) ?? "";
    if (isClaudeInterruptMarker(text)) {
      out.push(systemNoticeEnvelope("You stopped this turn", options, timestamp));
    } else if (text.length) {
      out.unshift(externalImportEnvelope({ type: "user_message", text, messageId: sourceId }, options, timestamp, sourceId));
    }
    return out;
  }

  if (role === "assistant") {
    blocks.forEach((block, blockIndex) => {
      if (isRecord(block)) {
        const type = stringOrNull(block.type);
        if (type === "thinking" || type === "redacted_thinking") return;
        const itemId = stringOrNull(block.id) ?? `${sourceId}:block:${blockIndex}`;
        if (type === "tool_use" || type === "server_tool_use") {
          const call = claudeToolCallEvent(block, itemId);
          state.toolNames.set(call.itemId, call.tool);
          out.push(externalImportEnvelope(call, options, timestamp, itemId));
          return;
        }
        if (type === "tool_result") {
          out.push(externalImportEnvelope(claudeToolResultEvent(block, itemId, state), options, timestamp, itemId));
          return;
        }
      }
      const text = contentBlockText(block);
      if (text.trim().length) {
        out.push(externalImportEnvelope({ type: "text", text, itemId: `${sourceId}:text:${blockIndex}` }, options, timestamp, sourceId));
      }
    });
  }

  return out;
}

/**
 * Claude-shaped JSONL records (Claude Code, Factory Droid) as content events,
 * without the import notices. `records[i]` is line `i`; non-objects are skipped,
 * as the caller leaves the turns the person rewound (`dropLeftBranches`).
 * `fallbackMs(i)` dates a record that carries no timestamp of its own.
 */
export function claudeRecordsToContentEvents(
  records: readonly unknown[],
  options: ExternalChatHistoryImportOptions,
  fallbackMs?: (index: number) => number,
): AgentChatEventEnvelope[] {
  const envelopes: AgentChatEventEnvelope[] = [];
  const state: ClaudeImportState = { toolNames: new Map(), boundary: null };
  records.forEach((record, index) => {
    if (!isRecord(record)) return;
    envelopes.push(...claudeRecordToEvents(record, options, index, state, fallbackMs?.(index)));
  });
  return envelopes;
}

export function claudeJsonlToChatEvents(
  lines: readonly string[],
  options: ExternalChatHistoryImportOptions,
): AgentChatEventEnvelope[] {
  const { records } = dropLeftBranches(
    lines.map(parseJsonObject),
    claudeSessionTree,
    undefined,
    options.transcriptBytesTruncated === true,
  );
  return finalizeExternalImportEvents(claudeRecordsToContentEvents(records, options), options);
}

function mapStatus(value: unknown): "running" | "completed" | "failed" {
  const status = typeof value === "string" ? value.toLowerCase() : "";
  if (status === "running" || status === "in_progress" || status === "inprogress") return "running";
  if (status === "failed" || status === "error") return "failed";
  return "completed";
}

function mapFileChangeKind(value: unknown): "create" | "modify" | "delete" {
  const raw = isRecord(value) ? value.type : value;
  const kind = typeof raw === "string" ? raw.toLowerCase() : "";
  if (kind === "create" || kind === "add" || kind === "added") return "create";
  if (kind === "delete" || kind === "remove" || kind === "removed") return "delete";
  return "modify";
}

function codexItemId(item: JsonRecord, fallback: string): string {
  return stringOrNull(item.id)
    ?? stringOrNull(item.itemId)
    ?? stringOrNull(item.item_id)
    ?? stringOrNull(item.call_id)
    ?? fallback;
}

function codexTurnId(turn: JsonRecord, fallback: string): string {
  return stringOrNull(turn.id)
    ?? stringOrNull(turn.turnId)
    ?? stringOrNull(turn.turn_id)
    ?? fallback;
}

function codexMessageRole(item: JsonRecord): string | null {
  return stringOrNull(item.role)
    ?? (stringOrNull(item.type) === "user_message" ? "user" : null)
    ?? (stringOrNull(item.type) === "agent_message" ? "assistant" : null);
}

function codexMessageText(item: JsonRecord): string {
  return contentToText(item.text ?? item.content ?? item.message ?? item.output ?? item.delta);
}

/**
 * Codex's phase label on an assistant message item. Codex sends it on
 * `agentMessage` items (and `phase` on rollout messages) only for some models;
 * anything else means the phase is unknown.
 *
 * `partial_answer` (codex 0.162+) means "stable answer text that more output
 * may follow" — it is a third answer-ish label, not narration. Reading it is
 * what keeps a finished-but-not-terminal answer from being mistaken for
 * commentary, which the turn fold then hides.
 */
const CODEX_MESSAGE_PHASES = ["commentary", "partial_answer", "final_answer"] as const;

export function codexMessagePhase(item: Record<string, unknown> | null | undefined): AgentChatTextPhase | undefined {
  const phase = item?.phase;
  return CODEX_MESSAGE_PHASES.find((known) => known === phase);
}

function codexThreadItemToEvents(
  item: JsonRecord,
  turn: JsonRecord,
  options: ExternalChatHistoryImportOptions,
  turnIndex: number,
  itemIndex: number,
): AgentChatEventEnvelope[] {
  const turnId = codexTurnId(turn, `codex-turn:${turnIndex}`);
  const itemId = codexItemId(item, `codex-item:${turnIndex}:${itemIndex}`);
  const itemType = stringOrNull(item.type) ?? "";
  const timestamp = timestampFrom(
    item.timestamp ?? item.createdAt ?? item.created_at ?? turn.startedAt ?? turn.createdAt ?? turn.created_at,
    (options.importedAt ?? Date.now()) + turnIndex + itemIndex,
  );
  const base = (event: AgentChatEvent, messageId: string = itemId): AgentChatEventEnvelope =>
    externalImportEnvelope(event, options, timestamp, messageId);

  switch (itemType) {
    case "agentMessage":
    case "agent_message": {
      const text = codexMessageText(item);
      const phase = codexMessagePhase(item);
      return text.trim().length ? [base({ type: "text", text, itemId, turnId, ...(phase ? { phase } : {}) })] : [];
    }
    case "userMessage":
    case "user_message": {
      const text = cleanExternalSessionUserText(codexMessageText(item)) ?? "";
      return text.trim().length ? [base({ type: "user_message", text, messageId: itemId, turnId })] : [];
    }
    case "message": {
      const role = codexMessageRole(item);
      const rawText = codexMessageText(item);
      const text = role === "user" ? cleanExternalSessionUserText(rawText) ?? "" : rawText;
      if (!text.trim().length) return [];
      if (role === "user") return [base({ type: "user_message", text, messageId: itemId, turnId })];
      if (role === "assistant") {
        const phase = codexMessagePhase(item);
        return [base({ type: "text", text, itemId, turnId, ...(phase ? { phase } : {}) })];
      }
      return [];
    }
    case "reasoning":
    case "agent_reasoning": {
      const text = [
        contentToText(item.summary),
        contentToText(item.content),
        contentToText(item.text),
      ].filter((part) => part.trim().length > 0).join("\n").trim();
      return text ? [base({ type: "reasoning", text, itemId, turnId })] : [];
    }
    case "plan": {
      const text = codexMessageText(item);
      return text.trim().length
        ? [base({ type: "plan", steps: [], explanation: text, streamingText: text, state: "complete", itemId, turnId })]
        : [];
    }
    case "commandExecution":
    case "command_execution": {
      const command = stringOrNull(item.command) ?? stringOrNull(item.cmd) ?? "command";
      const output = contentToText(item.aggregatedOutput ?? item.output ?? item.stdout ?? item.stderr);
      const cwd = stringOrNull(item.cwd) ?? "";
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : typeof item.exit_code === "number" ? item.exit_code : null;
      const durationMs = typeof item.durationMs === "number" ? item.durationMs : typeof item.duration_ms === "number" ? item.duration_ms : null;
      return [base({
        type: "command",
        command,
        cwd,
        output,
        itemId,
        turnId,
        status: mapStatus(item.status),
        ...(exitCode !== null ? { exitCode } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
      })];
    }
    case "fileChange":
    case "file_change": {
      const changes = Array.isArray(item.changes) ? item.changes : [item];
      return changes
        .map((change, changeIndex): AgentChatEventEnvelope | null => {
          if (!isRecord(change)) return null;
          const path = stringOrNull(change.path);
          if (!path) return null;
          return base({
            type: "file_change",
            path,
            diff: stringOrNull(change.unifiedDiff) ?? stringOrNull(change.diff) ?? "",
            kind: mapFileChangeKind(change.kind ?? change.type),
            itemId: changeIndex === 0 ? itemId : `${itemId}:${changeIndex}`,
            turnId,
            status: mapStatus(item.status),
          }, changeIndex === 0 ? itemId : `${itemId}:${changeIndex}`);
        })
        .filter((event): event is AgentChatEventEnvelope => event !== null);
    }
    case "webSearch":
    case "web_search": {
      const query = stringOrNull(item.query) ?? stringOrNull(item.input) ?? "";
      if (!query) return [];
      const action = isRecord(item.action) ? stringOrNull(item.action.kind) : stringOrNull(item.action);
      const normalizedResults = normalizeCodexWebSearchResults(item.results);
      return [base({
        type: "web_search",
        query,
        itemId,
        turnId,
        status: mapStatus(item.status),
        ...(action ? { action } : {}),
        ...(normalizedResults ? {
          results: normalizedResults.results,
          resultsTotal: normalizedResults.total,
        } : {}),
      })];
    }
    case "imageGeneration":
    case "image_generation": {
      return [base({
        type: "codex_image_generation",
        itemId,
        turnId,
        status: mapStatus(item.status),
        prompt: stringOrNull(item.prompt),
        revisedPrompt: stringOrNull(item.revisedPrompt) ?? stringOrNull(item.revised_prompt),
        result: stringOrNull(item.result),
        savedPath: stringOrNull(item.savedPath) ?? stringOrNull(item.saved_path),
        ...codexImageGenerationRefFields(item),
      })];
    }
    case "contextCompaction":
    case "context_compaction":
      return [base({ ...importedCompactionEvent("codex", { id: itemId }), turnId })];
    case "imageView":
    case "image_view": {
      return [base({
        type: "codex_image_view",
        itemId,
        turnId,
        status: mapStatus(item.status),
        path: stringOrNull(item.path),
        url: stringOrNull(item.url),
        title: stringOrNull(item.title),
      })];
    }
    case "mcpToolCall":
    case "dynamicToolCall":
    case "tool_call":
    case "function_call": {
      const toolName = stringOrNull(item.tool) ?? stringOrNull(item.name) ?? itemType;
      const server = stringOrNull(item.server);
      const tool = server ? `${server}:${toolName}` : toolName;
      const args = typeof item.arguments === "string" ? maybeParseJson(item.arguments) : item.arguments ?? item.input ?? {};
      return [base({ type: "tool_call", tool, args, itemId, turnId })];
    }
    case "tool_result":
    case "function_call_output": {
      return [base({
        type: "tool_result",
        tool: stringOrNull(item.tool) ?? stringOrNull(item.name) ?? "tool",
        result: stringifyResult(item.output ?? item.result ?? item.content ?? ""),
        itemId,
        turnId,
        status: mapStatus(item.status),
      })];
    }
    default:
      return [];
  }
}

function codexTurnFallbackEvents(
  turn: JsonRecord,
  options: ExternalChatHistoryImportOptions,
  turnIndex: number,
): AgentChatEventEnvelope[] {
  const turnId = codexTurnId(turn, `codex-turn:${turnIndex}`);
  const timestamp = timestampFrom(turn.startedAt ?? turn.createdAt ?? turn.created_at, (options.importedAt ?? Date.now()) + turnIndex);
  const out: AgentChatEventEnvelope[] = [];
  const userText = contentToText(turn.input ?? turn.userInput ?? turn.prompt);
  if (userText.trim().length) {
    out.push(externalImportEnvelope({ type: "user_message", text: userText, messageId: `${turnId}:user`, turnId }, options, timestamp, `${turnId}:user`));
  }
  const assistantText = contentToText(turn.output ?? turn.response ?? turn.assistantMessage ?? turn.assistant_message);
  if (assistantText.trim().length) {
    out.push(externalImportEnvelope({ type: "text", text: assistantText, itemId: `${turnId}:assistant`, turnId }, options, timestamp, `${turnId}:assistant`));
  }
  return out;
}

export function codexTurnsToChatEvents(
  turns: readonly unknown[],
  options: ExternalChatHistoryImportOptions,
): AgentChatEventEnvelope[] {
  return finalizeExternalImportEvents(codexTurnsToContentEvents(turns, options), options);
}

/** Codex thread turns (`{ items: [...] }`) as content events, without the import notices. */
export function codexTurnsToContentEvents(
  turns: readonly unknown[],
  options: ExternalChatHistoryImportOptions,
): AgentChatEventEnvelope[] {
  const envelopes: AgentChatEventEnvelope[] = [];
  turns.forEach((turn, turnIndex) => {
    if (!isRecord(turn)) return;
    const items = Array.isArray(turn.items)
      ? turn.items
      : Array.isArray(turn.events)
        ? turn.events
        : Array.isArray(turn.messages)
          ? turn.messages
          : [];
    if (items.length > 0) {
      items.forEach((item, itemIndex) => {
        if (!isRecord(item)) return;
        envelopes.push(...codexThreadItemToEvents(item, turn, options, turnIndex, itemIndex));
      });
      return;
    }
    envelopes.push(...codexTurnFallbackEvents(turn, options, turnIndex));
  });
  return envelopes;
}

export function deriveImportedChatTitle(
  envelopes: readonly AgentChatEventEnvelope[],
  provider: AgentChatImportProvider,
): string {
  const firstUser = envelopes.find((envelope) => envelope.event.type === "user_message");
  const firstAssistant = envelopes.find((envelope) => envelope.event.type === "text");
  const text = firstUser?.event.type === "user_message"
    ? firstUser.event.text
    : firstAssistant?.event.type === "text"
      ? firstAssistant.event.text
      : "";
  const normalized = normalizeWhitespace(text);
  if (normalized.length) {
    return normalized.length <= 72 ? normalized : `${normalized.slice(0, 71).trimEnd()}...`;
  }
  return provider === "claude" ? "Imported Claude chat" : "Imported Codex chat";
}

import {
  isParentVisibleTranscriptEnvelope,
  parseAgentChatTranscript,
  parseTranscriptLineEnvelope,
} from "../../../shared/chatTranscript";
import { applyPendingInputEvent } from "../../../shared/chatPendingInputRetention";
import { SupersededProgressTracker, type SubagentProgressRow } from "../../../shared/chatSubagentProgressFold";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import {
  readHistoryFileRange,
  readHistoryFileSize,
  type ReadHistoryFileRangeOptions,
} from "../storage/historyCompression";
import { subagentProgressRowOfLine } from "./chatTranscriptFileRead";

function historyRangeOptions(
  signal?: AbortSignal,
  supersessionScope?: string | null,
): AbortSignal | ReadHistoryFileRangeOptions | undefined {
  return supersessionScope ? { signal, supersessionScope } : signal;
}

/**
 * Byte-window pager for chat transcript JSONL files.
 *
 * `getChatEventHistory` hydrates only the LAST ~2MB of a transcript; this
 * module reads bounded windows of OLDER bytes so clients can scroll back
 * through arbitrarily large transcripts. Cursors are byte offsets that always
 * land on line starts: a page covers `[startOffset, beforeOffset)` and the
 * next older page is requested with `beforeOffset = startOffset`. Because the
 * transcript is append-only and cursors only move toward 0, concurrent
 * appends never affect already-issued pages.
 */

export const CHAT_EVENT_HISTORY_PAGE_DEFAULT_BYTES = 256 * 1024;
export const CHAT_EVENT_HISTORY_PAGE_MIN_BYTES = 64 * 1024;
export const CHAT_EVENT_HISTORY_PAGE_MAX_BYTES = 2_000_000;

export function clampHistoryPageBytes(maxBytes: number | null | undefined): number {
  const requested = typeof maxBytes === "number" && Number.isFinite(maxBytes)
    ? Math.floor(maxBytes)
    : CHAT_EVENT_HISTORY_PAGE_DEFAULT_BYTES;
  return Math.max(
    CHAT_EVENT_HISTORY_PAGE_MIN_BYTES,
    Math.min(CHAT_EVENT_HISTORY_PAGE_MAX_BYTES, requested),
  );
}

export type TranscriptHistoryPageRead = {
  envelopes: AgentChatEventEnvelope[];
  /** Logical byte offset of each corresponding envelope's JSONL row. */
  envelopeStartOffsets: number[];
  /**
   * Byte offset where this page begins (always on a line start). 0 means the
   * head of the file was reached. Guaranteed to be strictly less than the
   * requested `beforeOffset` whenever `beforeOffset > 0` and the file is
   * non-empty, so cursor loops always terminate.
   */
  startOffset: number;
  hasMore: boolean;
};

const EMPTY_PAGE: TranscriptHistoryPageRead = {
  envelopes: [],
  envelopeStartOffsets: [],
  startOffset: 0,
  hasMore: false,
};

/**
 * Read one page of transcript history ending (exclusively) at `beforeOffset`.
 *
 * - `beforeOffset <= 0` → empty page, head reached.
 * - `beforeOffset > file size` → clamped to the file size.
 * - When the window does not start at the head of the file, the first partial
 *   line is dropped and `startOffset` points at the byte right AFTER its
 *   terminating newline, so pages never overlap or skip lines.
 * - If the boundary lands inside one oversized row, the read expands up to
 *   the service's 2 MB page ceiling. A row larger than that is never loaded:
 *   the page is that one row, `startOffset` is the row's own start, and in
 *   its place the page carries a `system_notice` with status
 *   `HISTORY_ROW_OMITTED_NOTICE_STATUS` (see `readOmittedRowPage`). The
 *   cursor still never moves past a row without telling the client.
 *
 * Throws on filesystem errors (missing file, etc.) — callers decide how to
 * surface that.
 */
export async function readTranscriptHistoryPage(args: {
  transcriptPath: string;
  sessionId: string;
  beforeOffset: number;
  maxBytes?: number | null;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<TranscriptHistoryPageRead> {
  return await readHistoryPage(args, { parseOmittedRow: true });
}

/** The most bytes one parent page reads past to find rows the chat can show. */
const PARENT_PAGE_MAX_SCAN_BYTES = 64 * 1024 * 1024;
/** The most kept progress one page carries on top of its other rows. */
const PARENT_PAGE_MAX_PROGRESS_BYTES = 2 * 1024 * 1024;

type ParentPageRow = {
  envelope: AgentChatEventEnvelope;
  offset: number;
  bytes: number;
  progress: SubagentProgressRow | null;
};

/**
 * One page of the rows a parent chat can show.
 *
 * A byte page can consist entirely of child output, or of subagent progress
 * that later rows replaced (`SupersededProgressTracker`). Walk past those with
 * the physical cursor. Sequence resume still needs every row, so it reads
 * `readTranscriptHistoryPage` instead.
 *
 * - Refill space freed by activity and moderation hints for up to eight windows.
 * - A private-only suffix returns a progressing physical cursor for
 *   the next request.
 * - Replaced progress is known from the row's first bytes and costs no parse.
 *   A long workflow writes tens of megabytes of it, so the walk goes on, in
 *   larger windows, until half a page of other rows is found.
 */
export async function readParentTranscriptPage(args: Parameters<typeof readTranscriptHistoryPage>[0]): Promise<TranscriptHistoryPageRead> {
  const pageBytes = clampHistoryPageBytes(args.maxBytes);
  let requestedEnd: number | null = null;
  let beforeOffset = args.beforeOffset;
  let windowBytes = pageBytes;
  let rows: ParentPageRow[] = [];
  let progressBytes = 0;
  let skippedHints = false;
  for (let pages = 1; ; pages++) {
    args.signal?.throwIfAborted();
    const window = await readPageWindow({ ...args, beforeOffset, maxBytes: windowBytes });
    requestedEnd ??= window.kind === "omitted" ? window.row.end : window.endOffset;
    if (window.kind === "omitted") {
      // The row keeps a page of its own; rows already found end before it.
      if (rows.length) return parentPage(rows, beforeOffset, pageBytes);
      const page = await readOmittedRowPage({ ...window.row, parse: true });
      const visible = page.envelopes.map(isParentHistoryRow);
      const exhausted = pages >= 8 || (pages >= 2 && requestedEnd - page.startOffset - progressBytes >= 2 * pageBytes);
      if (visible.some(Boolean) || exhausted || !page.hasMore || page.startOffset >= beforeOffset) {
        return {
          ...page,
          envelopes: page.envelopes.filter((_, index) => visible[index]),
          envelopeStartOffsets: page.envelopeStartOffsets.filter((_, index) => visible[index]),
        };
      }
      beforeOffset = page.startOffset;
      continue;
    }
    const parsed = parseParentWindow(window.slice, window.startOffset, args.sessionId);
    skippedHints ||= parsed.skippedHints;
    progressBytes += parsed.replacedBytes;
    rows = withoutReplacedProgress([...parsed.rows, ...rows]);
    const atHead = window.startOffset <= 0 || window.startOffset >= beforeOffset;
    const scanned = requestedEnd - window.startOffset;
    const mostlyProgress = parsed.replacedBytes * 2 > window.slice.length;
    const done = mostlyProgress
      ? scanned >= PARENT_PAGE_MAX_SCAN_BYTES || contentBytes(rows) * 2 >= pageBytes
      : skippedHints
        ? scanned >= PARENT_PAGE_MAX_SCAN_BYTES || pages >= 8 || contentBytes(rows) * 2 >= pageBytes
        : rows.length > 0 || (pages >= 2 && scanned - progressBytes >= 2 * pageBytes);
    // One window is the page, also where it grew to recover a larger row.
    if (atHead || done) return parentPage(rows, window.startOffset, pages > 1 ? pageBytes : Number.POSITIVE_INFINITY);
    if (mostlyProgress) windowBytes = Math.min(CHAT_EVENT_HISTORY_PAGE_MAX_BYTES, windowBytes * 2);
    beforeOffset = window.startOffset;
  }
}

/**
 * What a row takes of the page. Kept progress takes nothing: there are a few
 * rows of it for each agent, and counted, those of a large workflow filled the
 * page and hid what came before it.
 */
function contentSize(row: ParentPageRow): number {
  return row.progress?.kind === "progress" ? 0 : row.bytes;
}

function contentBytes(rows: readonly ParentPageRow[]): number {
  return rows.reduce((total, row) => total + contentSize(row), 0);
}

function withoutReplacedProgress(rows: ParentPageRow[]): ParentPageRow[] {
  const tracker = new SupersededProgressTracker<ParentPageRow>();
  const replaced = new Set<ParentPageRow>();
  for (const row of rows) {
    const earlier = tracker.note(row.progress, row);
    if (earlier) replaced.add(earlier);
  }
  return replaced.size ? rows.filter((row) => !replaced.has(row)) : rows;
}

/**
 * The newest rows that fit the page. A walk past progress reads larger windows
 * than the caller asked for; what does not fit starts the next page.
 */
function parentPage(rows: ParentPageRow[], startOffset: number, pageBytes: number): TranscriptHistoryPageRead {
  let first = rows.length;
  let bytes = 0;
  let progressBytes = 0;
  while (first > 0) {
    const row = rows[first - 1]!;
    const size = contentSize(row);
    // One row may be larger than the page: the read grew to recover it.
    if (bytes > 0 && bytes + size > pageBytes) break;
    if (size === 0 && progressBytes > 0 && progressBytes + row.bytes > PARENT_PAGE_MAX_PROGRESS_BYTES) break;
    first -= 1;
    bytes += size;
    if (size === 0) progressBytes += row.bytes;
  }
  const kept = first > 0 ? rows.slice(first) : rows;
  const pageStart = first > 0 ? kept[0]!.offset : startOffset;
  return {
    envelopes: kept.map((row) => row.envelope),
    envelopeStartOffsets: kept.map((row) => row.offset),
    startOffset: pageStart,
    hasMore: pageStart > 0,
  };
}

// Live hints carry no history content. Keep physical reads and the sequence
// index lossless, including when the cursor itself refers to a hint.
function isHistoryHint(envelope: AgentChatEventEnvelope): boolean {
  const event = envelope.event;
  const type = event.type === "system_notice" && isOmittedHistoryRowNotice(envelope)
    ? event.omittedRow?.eventType : event.type;
  return type === "activity" || type === "codex_moderation_metadata";
}

export function isParentHistoryRow(envelope: AgentChatEventEnvelope): boolean {
  return isParentVisibleTranscriptEnvelope(envelope) && !isHistoryHint(envelope);
}

/** The window's parent-visible rows; progress that a later row in it replaced is not parsed. */
function parseParentWindow(
  slice: Buffer,
  sliceStart: number,
  sessionId: string,
): { rows: ParentPageRow[]; replacedBytes: number; skippedHints: boolean } {
  type Line = { bytes: Buffer; offset: number; size: number; progress: SubagentProgressRow | null; replaced: boolean };
  const tracker = new SupersededProgressTracker<Line>();
  const lines: Line[] = [];
  let replacedBytes = 0;
  for (let lineStart = 0; lineStart < slice.length;) {
    const newline = slice.indexOf(0x0a, lineStart);
    const lineEnd = newline >= 0 ? newline : slice.length;
    const next = newline >= 0 ? newline + 1 : slice.length;
    const bytes = slice.subarray(lineStart, lineEnd);
    const line: Line = {
      bytes,
      offset: sliceStart + lineStart,
      size: next - lineStart,
      progress: subagentProgressRowOfLine(bytes, sessionId),
      replaced: false,
    };
    const earlier = tracker.note(line.progress, line);
    if (earlier) {
      earlier.replaced = true;
      replacedBytes += earlier.size;
    }
    lines.push(line);
    lineStart = next;
  }
  const rows: ParentPageRow[] = [];
  let skippedHints = false;
  for (const line of lines) {
    if (line.replaced) continue;
    const trimmed = line.bytes.toString("utf8").trim();
    const envelope = trimmed ? parseTranscriptLineEnvelope(trimmed, sessionId) : null;
    if (!envelope || !isParentVisibleTranscriptEnvelope(envelope)) continue;
    if (isHistoryHint(envelope)) {
      skippedHints = true;
      continue;
    }
    rows.push({ envelope, offset: line.offset, bytes: line.size, progress: line.progress });
  }
  return { rows, replacedBytes, skippedHints };
}

type OmittedRowLocation = Omit<Parameters<typeof readOmittedRowPage>[0], "parse">;

/**
 * The whole rows of the byte window that ends at `beforeOffset`, or where the
 * oversized row is that fills it. The window grows from `maxBytes` until it
 * holds a row start, up to the service's 2 MB page ceiling.
 */
async function readPageWindow(args: {
  transcriptPath: string;
  sessionId: string;
  beforeOffset: number;
  maxBytes?: number | null;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<
  | { kind: "rows"; slice: Buffer; startOffset: number; endOffset: number }
  | { kind: "omitted"; row: OmittedRowLocation }
> {
  const { transcriptPath, sessionId } = args;
  const empty = { kind: "rows" as const, slice: Buffer.alloc(0), startOffset: 0, endOffset: 0 };
  const rangeOptions = historyRangeOptions(args.signal, args.supersessionScope);
  const beforeOffset = Number.isFinite(args.beforeOffset) ? Math.floor(args.beforeOffset) : 0;
  if (beforeOffset <= 0) return empty;

  const pageBytes = clampHistoryPageBytes(args.maxBytes);
  const size = await readHistoryFileSize(transcriptPath);
  const end = Math.min(beforeOffset, size);
  if (end <= 0) return empty;

  let readBytes = pageBytes;
  while (true) {
    const start = Math.max(0, end - readBytes);
    // Read one extra byte before the window (when possible) so we can tell
    // whether `start` itself sits on a line start (previous byte is "\n").
    const readStart = Math.max(0, start - 1);
    const slice = await readHistoryFileRange(
      transcriptPath,
      readStart,
      end - readStart,
      rangeOptions,
    );
    if (readStart === 0) return { kind: "rows", slice, startOffset: 0, endOffset: end };

    const firstNewline = slice.indexOf(0x0a);
    const lineStart = firstNewline >= 0 ? readStart + firstNewline + 1 : -1;
    if (lineStart >= 0 && lineStart < end) {
      return { kind: "rows", slice: slice.subarray(firstNewline + 1), startOffset: lineStart, endOffset: end };
    }
    if (readBytes >= CHAT_EVENT_HISTORY_PAGE_MAX_BYTES) {
      return {
        kind: "omitted",
        row: {
          transcriptPath,
          sessionId,
          searchBefore: readStart,
          end,
          ...(args.signal ? { signal: args.signal } : {}),
          ...(args.supersessionScope ? { supersessionScope: args.supersessionScope } : {}),
        },
      };
    }
    readBytes = Math.min(CHAT_EVENT_HISTORY_PAGE_MAX_BYTES, readBytes * 2);
  }
}

/**
 * `readTranscriptHistoryPage`, plus whether an oversized row is parsed for
 * its stand-in. A sequence-cursor read stepping over a run of oversized rows
 * passes false: each later row only needs its start found.
 */
async function readHistoryPage(
  args: Parameters<typeof readPageWindow>[0],
  options: { parseOmittedRow: boolean },
): Promise<TranscriptHistoryPageRead> {
  const window = await readPageWindow(args);
  if (window.kind === "omitted") return await readOmittedRowPage({ ...window.row, parse: options.parseOmittedRow });
  return {
    ...parsePageSlice(window.slice, window.startOffset, args.sessionId),
    startOffset: window.startOffset,
    hasMore: window.startOffset > 0,
  };
}

/**
 * Fallback byte-offset scanner used only when a custom/mocked
 * `parseAgentChatTranscript` implementation ignores `options.outStartOffsets`.
 * Production calls populate `outStartOffsets` in the single parse pass and
 * never invoke this path.
 */
export function computeTranscriptLineStartOffsets(
  raw: string,
  startOffset: number,
  sessionId: string,
): number[] {
  const offsets: number[] = [];
  let lineStart = 0;
  let byteOffset = 0;
  const len = raw.length;
  while (lineStart < len) {
    const nl = raw.indexOf("\n", lineStart);
    const lineEnd = nl >= 0 ? nl + 1 : len;
    const rawLine = raw.slice(lineStart, lineEnd);
    const trimmed = rawLine.trim();
    if (trimmed.length > 0 && parseTranscriptLineEnvelope(trimmed, sessionId) !== null) {
      offsets.push(startOffset + byteOffset);
    }
    byteOffset += Buffer.byteLength(rawLine, "utf8");
    lineStart = lineEnd;
  }
  return offsets;
}

/**
 * Single-pass JSONL parser over a UTF-8 `Buffer` slice: decodes once and runs
 * `JSON.parse` once via `parseAgentChatTranscript` while recording exact byte
 * start offsets.
 */
function parsePageSlice(
  slice: Buffer,
  sliceStart: number,
  sessionId: string,
): Pick<TranscriptHistoryPageRead, "envelopes" | "envelopeStartOffsets"> {
  const raw = slice.toString("utf8");
  const envelopeStartOffsets: number[] = [];
  const envelopes = parseAgentChatTranscript(raw, {
    sessionIdFilter: sessionId,
    startOffset: sliceStart,
    outStartOffsets: envelopeStartOffsets,
    byteLength: (line) => Buffer.byteLength(line, "utf8"),
  }).filter((entry) => entry.sessionId === sessionId);
  if (envelopeStartOffsets.length === envelopes.length) {
    return { envelopes, envelopeStartOffsets };
  }
  const fallbackOffsets = computeTranscriptLineStartOffsets(raw, sliceStart, sessionId);
  return {
    envelopes,
    envelopeStartOffsets: fallbackOffsets.length === envelopes.length
      ? fallbackOffsets
      : envelopes.map(() => sliceStart),
  };
}

/**
 * `system_notice.status` of the stand-in for a row too large to page. Every
 * client already draws a `system_notice` (a quiet info line), so an older
 * desktop, the web client or the phone shows it without knowing this status.
 */
const HISTORY_ROW_OMITTED_NOTICE_STATUS = "history_row_omitted";

/** True for the display-only stand-in a page carries for a row too large to page. */
export function isOmittedHistoryRowNotice(envelope: AgentChatEventEnvelope): boolean {
  return envelope.event.type === "system_notice"
    && envelope.event.status === HISTORY_ROW_OMITTED_NOTICE_STATUS
    && envelope.sequence === undefined;
}

/**
 * True for a stand-in whose row may have been a message (a user message or
 * a reply), or whose kind is unknown (too large to parse). A reader that
 * returns messages must report such a row as missing.
 */
export function omittedHistoryRowMayHoldMessage(envelope: AgentChatEventEnvelope): boolean {
  if (!isOmittedHistoryRowNotice(envelope) || envelope.event.type !== "system_notice") return false;
  const eventType = envelope.event.omittedRow?.eventType;
  return eventType === undefined || eventType === "user_message" || eventType === "text";
}

/** Chunk size of the backward scan for an oversized row's start. */
const OMITTED_ROW_SCAN_CHUNK_BYTES = 1024 * 1024;
/**
 * The largest transcript row this module materializes and parses. A sequence
 * probe skips larger rows; resume counts an omitted row at most this much.
 */
export const SEQUENCE_PROBE_MAX_ROW_BYTES = 8 * 1024 * 1024;
/**
 * An oversized row up to this size is read whole and parsed for its own
 * session, timestamp, event type and provenance: the probe's bound, and the
 * same transient cost.
 */
const OMITTED_ROW_PARSE_MAX_BYTES = SEQUENCE_PROBE_MAX_ROW_BYTES;

/**
 * Thrown when the file shrank under an oversized-row read (rewritten or
 * truncated mid-scan). Retryable: the caller's cursor has not moved.
 */
const HISTORY_CHANGED_DURING_READ = "chat_history_changed_during_read";

/**
 * The usual start of a transcript row: the chat service builds its envelopes
 * as `{ sessionId, timestamp, event, ... }` and the writer serializes them
 * with `JSON.stringify`, which keeps that key order. Not guaranteed for every
 * row, so it is only a best effort, used for a row too large to parse: its
 * chat (to drop another chat's row) and its timestamp (to date the stand-in).
 */
const LEADING_ENVELOPE_FIELDS = /^\s*\{"sessionId":"((?:[^"\\]|\\.)*)","timestamp":"([^"\\]{1,64})"(?:,"event":\{"type":"([A-Za-z0-9_.-]{1,64})")?/;

type OmittedRowFields = {
  timestamp?: string;
  eventType?: string;
  targetKind?: string;
};

/**
 * One JSONL row as an envelope of `sessionId` with an object event, or null
 * (blank, malformed, another chat's, or no event): the rows the transcript
 * parser keeps.
 */
function parseSessionEnvelope(
  raw: string,
  sessionId: string,
): (Partial<AgentChatEventEnvelope> & Pick<AgentChatEventEnvelope, "event">) | null {
  const trimmed = raw.trim();
  if (!trimmed.length) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<AgentChatEventEnvelope> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.sessionId !== "string" || parsed.sessionId.trim() !== sessionId) return null;
    if (!parsed.event || typeof parsed.event !== "object") return null;
    return parsed as Partial<AgentChatEventEnvelope> & Pick<AgentChatEventEnvelope, "event">;
  } catch {
    return null;
  }
}

/** The stand-in's fields from a row of at most `OMITTED_ROW_PARSE_MAX_BYTES`. */
function parseOmittedRowFields(raw: string, sessionId: string): OmittedRowFields | null {
  const parsed = parseSessionEnvelope(raw, sessionId);
  if (!parsed) return null;
  return {
    ...(typeof parsed.timestamp === "string" ? { timestamp: parsed.timestamp } : {}),
    ...(typeof parsed.event.type === "string" ? { eventType: parsed.event.type } : {}),
    ...(typeof parsed.provenance?.targetKind === "string" ? { targetKind: parsed.provenance.targetKind } : {}),
  };
}

/** A JSON string literal's body, decoded; null when it is not one. */
function decodeJsonStringBody(body: string): string | null {
  try {
    const decoded: unknown = JSON.parse(`"${body}"`);
    return typeof decoded === "string" ? decoded : null;
  } catch {
    return null;
  }
}

function formatOmittedRowSize(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** Plain words for the kinds of row that grow this large. */
const OMITTED_ROW_KIND_LABELS: Readonly<Record<string, string>> = {
  tool_result: "a tool result",
  tool_call: "a tool call",
  user_message: "a message",
  text: "a reply",
};

/**
 * The page for a row too large to page (`readTranscriptHistoryPage` found no
 * line start in its largest window). Nothing older than the row is skipped:
 * the page is exactly the row, `[rowStart, end)`, and the next page continues
 * from `rowStart`.
 *
 * 1. Scan backward from `searchBefore` in bounded chunks for the newline that
 *    ends the previous row; none before offset 0 means the row starts at 0.
 * 2. A row up to `OMITTED_ROW_PARSE_MAX_BYTES` is read and parsed for its
 *    session, timestamp, event type and provenance. A row of another chat, or
 *    a torn/malformed one, is dropped, as the normal parse drops it.
 * 3. A larger row (or one stepped over unparsed) is not parsed. Its usual
 *    `{"sessionId":…,"timestamp":…` start names its chat (another chat's row
 *    is dropped) and dates the stand-in. Without that start it is taken to be
 *    this chat's, since transcript files are keyed by chat id
 *    (`<sessionId>.jsonl`, `<sessionId>.chat.jsonl`), and dated at the epoch
 *    (stable across reads, so repeated pages stay identical).
 * 4. The stand-in is a `system_notice` with NO `sequence`. It is
 *    display-only: a durable log keyed on sequence (the phone's chat log,
 *    sync resume, delivery keys) never stores it as row N, so it can never
 *    take the real row's place, and a later full copy of row N is never
 *    deduped against it.
 *
 * Cost: the row's bytes minus the window already read, backward in 1 MB
 * reads, plus one read of the row (at most 8 MB, or 1 KB for a larger row).
 * Terminates for any input: the backward scan only moves toward offset 0.
 * A read that comes back short (the file shrank meanwhile) throws
 * `chat_history_changed_during_read` instead of reporting the head of the
 * chat; the caller's cursor has not moved, so a retry is safe.
 */
async function readOmittedRowPage(args: {
  transcriptPath: string;
  sessionId: string;
  /** No newline lies in `[searchBefore, end - 1)`. */
  searchBefore: number;
  end: number;
  /** False: stand in without parsing, as for a row past the parse bound. */
  parse: boolean;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<TranscriptHistoryPageRead> {
  const { transcriptPath, sessionId, end, signal, supersessionScope } = args;
  const rangeOptions = historyRangeOptions(signal, supersessionScope);
  let rowStart = 0;
  let scan = args.searchBefore;
  while (scan > 0) {
    signal?.throwIfAborted();
    const chunkStart = Math.max(0, scan - OMITTED_ROW_SCAN_CHUNK_BYTES);
    const chunk = await readHistoryFileRange(transcriptPath, chunkStart, scan - chunkStart, rangeOptions);
    if (chunk.length < scan - chunkStart) throw new Error(HISTORY_CHANGED_DURING_READ);
    const newline = chunk.lastIndexOf(0x0a);
    if (newline >= 0) {
      rowStart = chunkStart + newline + 1;
      break;
    }
    scan = chunkStart;
  }

  const page: TranscriptHistoryPageRead = {
    envelopes: [],
    envelopeStartOffsets: [],
    startOffset: rowStart,
    hasMore: rowStart > 0,
  };
  const standIn = await omittedRowStandIn({
    transcriptPath,
    sessionId,
    rowStart,
    rowBytes: end - rowStart,
    parse: args.parse,
    ...(signal ? { signal } : {}),
    ...(supersessionScope ? { supersessionScope } : {}),
  });
  if (standIn) {
    page.envelopes.push(standIn);
    page.envelopeStartOffsets.push(rowStart);
  }
  return page;
}

/**
 * The display-only stand-in for the oversized row `[rowStart, rowStart +
 * rowBytes)`, or null when the row is another chat's or torn (the normal
 * parse drops those too). See `readOmittedRowPage` for the rules.
 */
async function omittedRowStandIn(args: {
  transcriptPath: string;
  sessionId: string;
  rowStart: number;
  rowBytes: number;
  parse: boolean;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<AgentChatEventEnvelope | null> {
  const { transcriptPath, sessionId, rowStart, rowBytes, signal, supersessionScope } = args;
  const rangeOptions = historyRangeOptions(signal, supersessionScope);
  let fields: OmittedRowFields;
  if (args.parse && rowBytes <= OMITTED_ROW_PARSE_MAX_BYTES) {
    const row = await readHistoryFileRange(transcriptPath, rowStart, rowBytes, rangeOptions);
    if (row.length < rowBytes) throw new Error(HISTORY_CHANGED_DURING_READ);
    const parsed = parseOmittedRowFields(row.toString("utf8"), sessionId);
    if (!parsed) return null;
    fields = parsed;
  } else {
    const head = await readHistoryFileRange(transcriptPath, rowStart, 1024, rangeOptions);
    const leading = LEADING_ENVELOPE_FIELDS.exec(head.toString("utf8"));
    const rowSessionId = leading ? decodeJsonStringBody(leading[1]!) : null;
    // A row that names another chat is dropped, as a parsed one would be.
    if (rowSessionId !== null && rowSessionId.trim() !== sessionId) return null;
    // The event's type, when the row starts `"event":{"type":…` as usual, so a
    // huge tool result is not reported as a possible missing message; else
    // left unknown (treated as possibly a message).
    fields = leading ? { timestamp: leading[2]!, ...(leading[3] ? { eventType: leading[3] } : {}) } : {};
  }

  const kindLabel = fields.eventType ? OMITTED_ROW_KIND_LABELS[fields.eventType] : undefined;
  const stoodInFor = kindLabel ? ` (${kindLabel})` : "";
  return {
    sessionId,
    timestamp: fields.timestamp ?? new Date(0).toISOString(),
    event: {
      type: "system_notice",
      noticeKind: "info",
      severity: "info",
      status: HISTORY_ROW_OMITTED_NOTICE_STATUS,
      message: "One very large entry was left out of this chat's history.",
      detail: `The entry${stoodInFor} is ${formatOmittedRowSize(rowBytes)}, more than chat history loads at once (${formatOmittedRowSize(CHAT_EVENT_HISTORY_PAGE_MAX_BYTES)}). It is still saved in the chat's transcript file.`,
      omittedRow: {
        offset: rowStart,
        bytes: rowBytes,
        ...(fields.eventType ? { eventType: fields.eventType } : {}),
      },
    },
    ...(fields.targetKind ? { provenance: { targetKind: fields.targetKind } } : {}),
  };
}

const SEQUENCE_PROBE_CHUNK_BYTES = 64 * 1024;

type SequencedRowProbe = { lineStart: number; sequence: number };

function parseSequencedRow(raw: string, sessionId: string): number | null {
  const sequence = parseSessionEnvelope(raw, sessionId)?.sequence;
  return typeof sequence === "number" && Number.isFinite(sequence) && sequence > 0
    ? Math.floor(sequence)
    : null;
}

/**
 * The first row of `sessionId` that starts at or after `offset` and carries a
 * sequence, or null at EOF. Reads forward in bounded chunks.
 */
async function probeSequencedRowAtOrAfter(args: {
  transcriptPath: string;
  sessionId: string;
  offset: number;
  size: number;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<SequencedRowProbe | null> {
  const { transcriptPath, sessionId, size, signal, supersessionScope } = args;
  const rangeOptions = historyRangeOptions(signal, supersessionScope);
  // Find the first line start at or after `offset`.
  let lineStart: number;
  if (args.offset <= 0) {
    lineStart = 0;
  } else {
    let scan = args.offset - 1;
    lineStart = -1;
    while (scan < size) {
      signal?.throwIfAborted();
      const chunk = await readHistoryFileRange(
        transcriptPath,
        scan,
        Math.min(SEQUENCE_PROBE_CHUNK_BYTES, size - scan),
        rangeOptions,
      );
      if (chunk.length === 0) break;
      const newline = chunk.indexOf(0x0a);
      if (newline >= 0) {
        lineStart = scan + newline + 1;
        break;
      }
      scan += chunk.length;
    }
    if (lineStart < 0) return null;
  }
  // Walk rows forward until one carries a sequence.
  while (lineStart < size) {
    signal?.throwIfAborted();
    let length = Math.min(SEQUENCE_PROBE_CHUNK_BYTES, size - lineStart);
    let row: Buffer | null = null;
    let rowEnd = -1;
    while (true) {
      const chunk = await readHistoryFileRange(transcriptPath, lineStart, length, rangeOptions);
      const newline = chunk.indexOf(0x0a);
      if (newline >= 0) {
        row = chunk.subarray(0, newline);
        rowEnd = lineStart + newline + 1;
        break;
      }
      if (lineStart + chunk.length >= size) {
        row = chunk;
        rowEnd = size;
        break;
      }
      if (length >= SEQUENCE_PROBE_MAX_ROW_BYTES) {
        // Too large to parse here: skip to the end of this row.
        let skip = lineStart + chunk.length;
        rowEnd = -1;
        while (skip < size) {
          const next = await readHistoryFileRange(
            transcriptPath,
            skip,
            Math.min(SEQUENCE_PROBE_CHUNK_BYTES, size - skip),
            rangeOptions,
          );
          if (next.length === 0) break;
          const skipNewline = next.indexOf(0x0a);
          if (skipNewline >= 0) {
            rowEnd = skip + skipNewline + 1;
            break;
          }
          skip += next.length;
        }
        row = null;
        break;
      }
      length = Math.min(size - lineStart, length * 2, SEQUENCE_PROBE_MAX_ROW_BYTES);
    }
    if (row) {
      const sequence = parseSequencedRow(row.toString("utf8"), sessionId);
      if (sequence != null) return { lineStart, sequence };
    }
    if (rowEnd < 0 || rowEnd <= lineStart) return null;
    lineStart = rowEnd;
  }
  return null;
}

/**
 * Byte offset of the first row whose sequence is `>= sequence` — the exclusive
 * end of "everything older than `sequence`". Binary search over line starts:
 * the durable transcript's sequences increase with file position, so the probe
 * predicate is monotone and the search costs O(log size) bounded reads.
 * Returns the file size when every row is older.
 */
export async function findTranscriptOffsetForSequence(args: {
  transcriptPath: string;
  sessionId: string;
  sequence: number;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<number> {
  const size = await readHistoryFileSize(args.transcriptPath);
  let lo = 0;
  let hi = size;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = await probeSequencedRowAtOrAfter({ ...args, offset: mid, size });
    if (!probe || probe.sequence >= args.sequence) {
      hi = mid;
    } else {
      // Every offset up to this row's start probes the same (older) row.
      lo = Math.max(mid + 1, probe.lineStart + 1);
    }
  }
  const first = await probeSequencedRowAtOrAfter({ ...args, offset: lo, size });
  return first && first.sequence >= args.sequence ? first.lineStart : size;
}

/**
 * One page of history OLDER than `beforeSequence` (a persisted envelope
 * sequence) — the sequence-cursor twin of `readTranscriptHistoryPage`, for
 * clients whose cached log trims its oldest rows and so cannot keep a byte
 * cursor. Same byte window, same ordering (oldest first), same `hasMore`.
 */
export async function readTranscriptHistoryPageBeforeSequence(args: {
  transcriptPath: string;
  sessionId: string;
  beforeSequence: number;
  maxBytes?: number | null;
  signal?: AbortSignal;
  supersessionScope?: string | null;
  /**
   * Rows the caller will show the client (parent-visible ones); the rest
   * (filtered after this read) cannot serve as the client's next cursor.
   * Default: every row.
   */
  isVisible?: (envelope: AgentChatEventEnvelope) => boolean;
}): Promise<TranscriptHistoryPageRead> {
  const beforeSequence = Math.floor(args.beforeSequence);
  if (!Number.isFinite(beforeSequence) || beforeSequence <= 1) return { ...EMPTY_PAGE };
  const beforeOffset = await findTranscriptOffsetForSequence({
    transcriptPath: args.transcriptPath,
    sessionId: args.sessionId,
    sequence: beforeSequence,
    ...(args.signal ? { signal: args.signal } : {}),
    ...(args.supersessionScope ? { supersessionScope: args.supersessionScope } : {}),
  });
  const pageArgs = {
    transcriptPath: args.transcriptPath,
    sessionId: args.sessionId,
    maxBytes: args.maxBytes,
    ...(args.signal ? { signal: args.signal } : {}),
    ...(args.supersessionScope ? { supersessionScope: args.supersessionScope } : {}),
  };
  // A client that names what it shows needs no replaced progress. The first row
  // of each run stays, so the reply's oldest sequence still moves past the run.
  let page = args.isVisible
    ? await readParentTranscriptPage({ ...pageArgs, beforeOffset })
    : await readTranscriptHistoryPage({ ...pageArgs, beforeOffset });
  // Invariant: the reply holds a row the client can use as its next cursor
  // (sequenced, older than the cursor, visible), or `hasMore: false`; else the
  // client asks for this page forever. Until then, older pages are read and
  // only their visible sequenced rows and stand-ins are kept. Cost: oversized
  // rows are stepped over unparsed; at worst one request scans back to the
  // head, which ends paging, so it is paid once.
  const isVisible = (envelope: AgentChatEventEnvelope) =>
    !args.isVisible || (isParentHistoryRow(envelope) && args.isVisible(envelope));
  const hasUsableRow = (read: TranscriptHistoryPageRead) => read.envelopes.some((envelope) =>
    typeof envelope.sequence === "number" && envelope.sequence < beforeSequence && isVisible(envelope));
  while (page.hasMore && !hasUsableRow(page)) {
    const older = await readHistoryPage({ ...pageArgs, beforeOffset: page.startOffset }, { parseOmittedRow: false });
    const keep = older.envelopes.map((envelope) =>
      (typeof envelope.sequence === "number" || isOmittedHistoryRowNotice(envelope)) && isVisible(envelope));
    page = {
      envelopes: [...older.envelopes.filter((_, index) => keep[index]), ...page.envelopes],
      envelopeStartOffsets: [
        ...older.envelopeStartOffsets.filter((_, index) => keep[index]),
        ...page.envelopeStartOffsets,
      ],
      startOffset: older.startOffset,
      hasMore: older.hasMore,
    };
  }
  // Defensive: a legacy file whose numbering restarted can put a newer
  // sequence below the cut. Never hand those back as "older".
  const keep = page.envelopes.map((envelope) =>
    !(typeof envelope.sequence === "number" && envelope.sequence >= beforeSequence));
  if (keep.every(Boolean)) return page;
  return {
    ...page,
    envelopes: page.envelopes.filter((_, index) => keep[index]),
    envelopeStartOffsets: page.envelopeStartOffsets.filter((_, index) => keep[index]),
  };
}

/**
 * A page of NEWER history: the rows in `[startOffset, endOffset)`, oldest
 * first. `startOffset` is the requested `afterOffset` (moved to the next line
 * start when it was not on one); `endOffset` is the next request's
 * `afterOffset`. Both are append-stable byte offsets, so a page never shifts
 * when the chat writes more.
 */
export type TranscriptHistoryNewerPageRead = TranscriptHistoryPageRead & {
  /** Byte offset just past the page's last whole row (a line start). */
  endOffset: number;
  /**
   * Whole rows exist past `endOffset`. False once the read reached the end of
   * the file: what is left there is at most one row still being written, and
   * the live stream delivers it.
   */
  hasNewer: boolean;
};

/**
 * Read one page of history NEWER than `afterOffset`: the forward twin of
 * `readTranscriptHistoryPage`, for a client that jumped back into a chat's
 * history and scrolls down toward the live tail.
 *
 * - `afterOffset >= file size` → empty page, `hasNewer: false`.
 * - The page holds only whole rows. When the window ends inside a row, the
 *   read grows up to the 2 MB page ceiling. A row larger than that becomes the
 *   whole page, as its `system_notice` stand-in (see `readOmittedRowPage`).
 * - `endOffset` is strictly greater than `afterOffset` whenever `hasNewer` is
 *   true, so a cursor loop always ends.
 */
export async function readTranscriptHistoryPageAfterOffset(args: {
  transcriptPath: string;
  sessionId: string;
  afterOffset: number;
  maxBytes?: number | null;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<TranscriptHistoryNewerPageRead> {
  const { transcriptPath, sessionId, signal, supersessionScope } = args;
  const rangeOptions = historyRangeOptions(signal, supersessionScope);
  const afterOffset = Number.isFinite(args.afterOffset) ? Math.max(0, Math.floor(args.afterOffset)) : 0;
  const size = await readHistoryFileSize(transcriptPath);
  const emptyAt = (offset: number, hasNewer = false): TranscriptHistoryNewerPageRead => ({
    envelopes: [],
    envelopeStartOffsets: [],
    startOffset: offset,
    hasMore: offset > 0,
    endOffset: offset,
    hasNewer,
  });
  if (afterOffset >= size) return emptyAt(afterOffset);

  const pageBytes = clampHistoryPageBytes(args.maxBytes);
  // Read one byte before the cursor (when there is one) to tell whether the
  // cursor sits on a line start; a stale cursor inside a row moves to the next.
  const readStart = Math.max(0, afterOffset - 1);
  let readBytes = pageBytes;
  while (true) {
    signal?.throwIfAborted();
    const length = Math.min(size - readStart, readBytes + (afterOffset - readStart));
    const slice = await readHistoryFileRange(transcriptPath, readStart, length, rangeOptions);
    const reachedEnd = readStart + slice.length >= size;
    let bodyStart = afterOffset - readStart;
    if (afterOffset > 0 && slice[0] !== 0x0a) {
      const newline = slice.indexOf(0x0a);
      if (newline < 0) {
        if (reachedEnd) return emptyAt(afterOffset);
        if (readBytes >= CHAT_EVENT_HISTORY_PAGE_MAX_BYTES) {
          // The cursor sits inside a row too large to page: start after it.
          const rowEnd = await findRowEndAfter({ transcriptPath, from: readStart + slice.length, size, signal, supersessionScope });
          if (rowEnd == null) return emptyAt(afterOffset);
          return await readTranscriptHistoryPageAfterOffset({ ...args, afterOffset: rowEnd });
        }
        readBytes = Math.min(CHAT_EVENT_HISTORY_PAGE_MAX_BYTES, readBytes * 2);
        continue;
      }
      bodyStart = newline + 1;
    }
    const startOffset = readStart + bodyStart;
    const lastNewline = slice.lastIndexOf(0x0a);
    if (lastNewline >= bodyStart) {
      const endOffset = readStart + lastNewline + 1;
      return {
        ...parsePageSlice(slice.subarray(bodyStart, lastNewline + 1), startOffset, sessionId),
        startOffset,
        hasMore: startOffset > 0,
        endOffset,
        hasNewer: !reachedEnd && endOffset < size,
      };
    }
    // No whole row in the window. At the end of the file that is a row still
    // being written: the live stream delivers it.
    if (reachedEnd) return emptyAt(startOffset);
    // The cursor sat inside a row and the window spent its bytes reaching the
    // next line start: read the next row with a full budget from there, so
    // the leftover bytes never make a normal row look too large.
    if (startOffset > afterOffset) return await readTranscriptHistoryPageAfterOffset({ ...args, afterOffset: startOffset });
    if (readBytes >= CHAT_EVENT_HISTORY_PAGE_MAX_BYTES) {
      const rowEnd = await findRowEndAfter({ transcriptPath, from: readStart + slice.length, size, signal, supersessionScope });
      if (rowEnd == null) return emptyAt(startOffset);
      const standIn = await omittedRowStandIn({
        transcriptPath,
        sessionId,
        rowStart: startOffset,
        rowBytes: rowEnd - startOffset,
        parse: true,
        ...(signal ? { signal } : {}),
        ...(supersessionScope ? { supersessionScope } : {}),
      });
      return {
        envelopes: standIn ? [standIn] : [],
        envelopeStartOffsets: standIn ? [startOffset] : [],
        startOffset,
        hasMore: startOffset > 0,
        endOffset: rowEnd,
        hasNewer: rowEnd < size,
      };
    }
    readBytes = Math.min(CHAT_EVENT_HISTORY_PAGE_MAX_BYTES, readBytes * 2);
  }
}

/**
 * The offset just past the first newline at or after `from`, read forward in
 * bounded chunks; null when the file ends first (a row still being written).
 */
async function findRowEndAfter(args: {
  transcriptPath: string;
  from: number;
  size: number;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<number | null> {
  const rangeOptions = historyRangeOptions(args.signal, args.supersessionScope);
  let scan = args.from;
  while (scan < args.size) {
    args.signal?.throwIfAborted();
    const chunk = await readHistoryFileRange(
      args.transcriptPath,
      scan,
      Math.min(OMITTED_ROW_SCAN_CHUNK_BYTES, args.size - scan),
      rangeOptions,
    );
    if (chunk.length === 0) return null;
    const newline = chunk.indexOf(0x0a);
    if (newline >= 0) return scan + newline + 1;
    scan += chunk.length;
  }
  return null;
}

/** A bounded slice of history around one sequence, with cursors both ways. */
export type TranscriptHistoryWindowRead = TranscriptHistoryNewerPageRead & {
  /**
   * Byte offset of the first row whose sequence is at or after the requested
   * one (the file size when no row is). The window holds the rows from about
   * a quarter page before it to a page after it.
   */
  anchorOffset: number;
};

/**
 * A window of history around `aroundSequence`, read without paging from the
 * tail: a binary search finds the row (O(log size) bounded reads), then one
 * page reads back from it and one page reads forward. A match deep in a chat
 * far larger than any client's resident window is one request away.
 *
 * The window keeps a quarter of its bytes before the row and the rest after
 * it: a reader steps through matches forward and reads on from each one.
 * `startOffset`/`hasMore` continue older (`readTranscriptHistoryPage`);
 * `endOffset`/`hasNewer` continue newer
 * (`readTranscriptHistoryPageAfterOffset`). A sequence past the end, or a
 * transcript with no sequences, answers with the newest page.
 */
export async function readTranscriptHistoryWindowAroundSequence(args: {
  transcriptPath: string;
  sessionId: string;
  aroundSequence: number;
  maxBytes?: number | null;
  signal?: AbortSignal;
  supersessionScope?: string | null;
}): Promise<TranscriptHistoryWindowRead> {
  const pageBytes = clampHistoryPageBytes(args.maxBytes);
  const common = {
    transcriptPath: args.transcriptPath,
    sessionId: args.sessionId,
    ...(args.signal ? { signal: args.signal } : {}),
    ...(args.supersessionScope ? { supersessionScope: args.supersessionScope } : {}),
  };
  const sequence = Number.isFinite(args.aroundSequence) ? Math.max(1, Math.floor(args.aroundSequence)) : 1;
  const anchorOffset = await findTranscriptOffsetForSequence({ ...common, sequence });
  const older = await readTranscriptHistoryPage({
    ...common,
    beforeOffset: anchorOffset,
    maxBytes: Math.floor(pageBytes / 4),
  });
  const newer = await readTranscriptHistoryPageAfterOffset({
    ...common,
    afterOffset: anchorOffset,
    maxBytes: pageBytes,
  });
  return {
    envelopes: [...older.envelopes, ...newer.envelopes],
    envelopeStartOffsets: [...older.envelopeStartOffsets, ...newer.envelopeStartOffsets],
    startOffset: anchorOffset > 0 ? older.startOffset : 0,
    hasMore: anchorOffset > 0 && older.hasMore,
    endOffset: newer.endOffset,
    hasNewer: newer.hasNewer,
    anchorOffset,
  };
}

/**
 * The chat's events exactly as written, newest pages first, back to the first
 * one at or before `since` (or just the newest two pages without one).
 * `reachedSince` is false when the cursor lies further back than the pages
 * read. The lossy reader behind `readTranscript` swaps non-conversation rows
 * for stand-ins, so lifecycle events need this one.
 */
export async function readEnvelopesBackToSequence(args: {
  transcriptPath: string;
  sessionId: string;
  since: number | null;
  sinceAtMs?: number | null;
  onPageError: (error: unknown) => void;
}): Promise<{ envelopes: AgentChatEventEnvelope[]; reachedSince: boolean }> {
  const { since } = args;
  const sinceAtMs = args.sinceAtMs ?? null;
  const hasFilter = since !== null || sinceAtMs !== null;
  const pages: AgentChatEventEnvelope[][] = [];
  let cursor = await readHistoryFileSize(args.transcriptPath);
  let reachedSince = !hasFilter;
  const maxPages = hasFilter ? 16 : 2;
  for (let count = 0; cursor > 0 && count < maxPages; count += 1) {
    let page: TranscriptHistoryPageRead;
    try {
      page = await readTranscriptHistoryPage({
        transcriptPath: args.transcriptPath,
        sessionId: args.sessionId,
        beforeOffset: cursor,
        maxBytes: CHAT_EVENT_HISTORY_PAGE_DEFAULT_BYTES,
      });
    } catch (error) {
      args.onPageError(error);
      break;
    }
    cursor = page.startOffset;
    pages.unshift(page.envelopes);
    if (since !== null && page.envelopes.some((entry) => (entry.sequence ?? Number.POSITIVE_INFINITY) <= since)) {
      reachedSince = true;
      break;
    }
    // Only non-imported (live) envelopes have monotonic timestamps; imported rows and omitted-row
    // stand-ins (which drop provenance while keeping old timestamps) must not stop the scan early.
    if (sinceAtMs !== null && page.envelopes.some((entry) => {
      if (entry.provenance || isOmittedHistoryRowNotice(entry)) return false;
      const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      return Number.isFinite(at) && at < sinceAtMs;
    })) {
      reachedSince = true;
      break;
    }
    if (!page.hasMore) {
      reachedSince = true;
      break;
    }
  }
  return { envelopes: pages.flat(), reachedSince };
}

const PENDING_INPUT_SCAN_CHUNK_BYTES = 1024 * 1024;
const PENDING_INPUT_SCAN_MAX_LINE_BYTES = 8 * 1024 * 1024;
/**
 * A question can wait while background agents write for hours. Past an earlier
 * limit of 64 MB it was not found, and it was closed unanswered. The scan only searches bytes, and the chat service extends a finished one.
 */
const PENDING_INPUT_SCAN_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const PENDING_INPUT_SCAN_NEEDLES = [
  Buffer.from('"approval_request"'),
  Buffer.from('"structured_question"'),
  Buffer.from('"pending_input_resolved"'),
  Buffer.from('"auto_approval_review"'),
  Buffer.from('"turnStatus":"started"'),
  Buffer.from('"turnStatus": "started"'),
  Buffer.from('"user_message"'),
] as const;

function bufferContainsPendingInputNeedle(buf: Buffer): boolean {
  for (const needle of PENDING_INPUT_SCAN_NEEDLES) {
    if (buf.indexOf(needle) >= 0) return true;
  }
  return false;
}

export type TranscriptPendingInputScanResult = {
  envelopes: AgentChatEventEnvelope[];
  /**
   * True only when the scan covered `[0, beforeOffset)` completely without
   * truncation, skipped oversized lines, or an incomplete mid-append trailing
   * line. Callers must NEVER treat `complete: false` as proof that no open card
   * exists.
   */
  complete: boolean;
  /**
   * True when `[0, scannedUpTo)` itself was covered completely (without
   * truncation or skipped oversized lines). Pass this as `seed.complete` when
   * extending the scan after a mid-line append completes.
   */
  scannedUpToComplete: boolean;
  scannedUpTo: number;
};

/**
 * Stream-scan `[start, beforeOffset)` for parent-visible pending-input cards
 * still open before `beforeOffset`, by the one shared rule
 * (`applyPendingInputEvent`).
 *
 * Supports incremental extension via `seed` (`startOffset`, `envelopes`,
 * `complete`) so growing append-only transcripts only scan newly written bytes
 * rather than re-scanning the whole file on every tail shift. Uses raw
 * `Buffer.indexOf` prefiltering over complete newline-terminated slices so
 * chunks without approval/receipt/turn-start records pay zero UTF-8 decode or
 * JSON parse cost, while never splitting a line or needle across chunk
 * boundaries. Supports both plain `.jsonl` and compressed `.jsonl.gz` via
 * `readHistoryFileRange`.
 */
export async function scanTranscriptPendingInputEnvelopesBeforeOffset(args: {
  transcriptPath: string;
  sessionId: string;
  beforeOffset: number;
  maxScanBytes?: number;
  seed?: {
    startOffset: number;
    envelopes: readonly AgentChatEventEnvelope[];
    complete: boolean;
  };
  signal?: AbortSignal;
}): Promise<TranscriptPendingInputScanResult> {
  const beforeOffset = Number.isFinite(args.beforeOffset) ? Math.floor(args.beforeOffset) : 0;
  if (beforeOffset <= 0) return { envelopes: [], complete: true, scannedUpToComplete: true, scannedUpTo: 0 };
  const maxScanBytes = typeof args.maxScanBytes === "number" && Number.isFinite(args.maxScanBytes)
    ? Math.max(PENDING_INPUT_SCAN_CHUNK_BYTES, Math.floor(args.maxScanBytes))
    : PENDING_INPUT_SCAN_DEFAULT_MAX_BYTES;
  const logicalSize = await readHistoryFileSize(args.transcriptPath);
  const scanEnd = Math.min(beforeOffset, logicalSize);
  if (scanEnd <= 0) return { envelopes: [], complete: true, scannedUpToComplete: true, scannedUpTo: 0 };

  const usableSeed = args.seed && args.seed.startOffset >= 0 && args.seed.startOffset <= scanEnd
    ? args.seed
    : null;
  const scanStart = usableSeed
    ? usableSeed.startOffset
    : Math.max(0, scanEnd - maxScanBytes);
  let complete = usableSeed ? usableSeed.complete : scanStart === 0;

  const unresolved = new Map<string, AgentChatEventEnvelope>();
  if (usableSeed) {
    for (const envelope of usableSeed.envelopes) {
      if (envelope.event.type === "approval_request" || envelope.event.type === "structured_question") {
        const itemId = typeof envelope.event.itemId === "string" ? envelope.event.itemId.trim() : "";
        if (itemId.length) unresolved.set(itemId, envelope);
      }
    }
  }
  if (scanStart >= scanEnd) {
    return { envelopes: [...unresolved.values()], complete, scannedUpToComplete: complete, scannedUpTo: scanEnd };
  }

  let readOffset = usableSeed ? scanStart : Math.max(0, scanStart - 1);
  let alignFirstLine = !usableSeed && readOffset > 0;
  let lastCompleteOffset = scanStart;
  let carry: Buffer = Buffer.alloc(0);
  let skipOversizedLine = false;
  let truncatedRead = false;

  const processLine = (line: Buffer): void => {
    if (line.length > PENDING_INPUT_SCAN_MAX_LINE_BYTES) {
      complete = false;
      return;
    }
    if (line.length === 0) return;
    if (!bufferContainsPendingInputNeedle(line)) return;
    const raw = line.toString("utf8");
    for (const envelope of parseAgentChatTranscript(raw, {
      sessionIdFilter: args.sessionId,
      onMalformedLine: () => {
        complete = false;
      },
    })) {
      if (envelope.sessionId !== args.sessionId || !isParentVisibleTranscriptEnvelope(envelope)) continue;
      applyPendingInputEvent(unresolved, envelope);
    }
  };

  while (readOffset < scanEnd) {
    args.signal?.throwIfAborted();
    const length = Math.min(PENDING_INPUT_SCAN_CHUNK_BYTES, scanEnd - readOffset);
    const chunk = await readHistoryFileRange(args.transcriptPath, readOffset, length, args.signal);
    if (chunk.length === 0) {
      complete = false;
      truncatedRead = true;
      break;
    }
    readOffset += chunk.length;

    let buffer = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    carry = Buffer.alloc(0);

    if (alignFirstLine || skipOversizedLine) {
      const firstNewline = buffer.indexOf(0x0a);
      if (firstNewline < 0) {
        if (skipOversizedLine) complete = false;
        skipOversizedLine = true;
        alignFirstLine = false;
        continue;
      }
      buffer = buffer.subarray(firstNewline + 1);
      lastCompleteOffset = readOffset - buffer.length;
      alignFirstLine = false;
      skipOversizedLine = false;
    }

    const lastNewline = buffer.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      if (buffer.length > PENDING_INPUT_SCAN_MAX_LINE_BYTES) {
        complete = false;
        skipOversizedLine = true;
      } else {
        carry = buffer;
      }
      continue;
    }

    const completeLines = buffer.subarray(0, lastNewline);
    const trailing = buffer.subarray(lastNewline + 1);
    lastCompleteOffset = readOffset - trailing.length;
    if (trailing.length > PENDING_INPUT_SCAN_MAX_LINE_BYTES) {
      complete = false;
      skipOversizedLine = true;
    } else if (trailing.length > 0) {
      carry = trailing;
    }

    // Fast path: skip line splitting entirely when no needle appears in this slice.
    if (!bufferContainsPendingInputNeedle(completeLines)) continue;

    let lineStart = 0;
    for (;;) {
      const newline = completeLines.indexOf(0x0a, lineStart);
      if (newline < 0) {
        processLine(completeLines.subarray(lineStart));
        break;
      }
      processLine(completeLines.subarray(lineStart, newline));
      lineStart = newline + 1;
    }
  }

  // Never advance `scannedUpTo` into an unterminated trailing line (e.g. a
  // concurrent append read mid-line): leave `scannedUpTo` at the byte right
  // after the last newline so the next incremental scan re-reads the line once
  // complete. If the trailing bytes are non-whitespace and not valid JSON, mark
  // `complete: false` while keeping `scannedUpToComplete` accurate for the
  // prefix `[0, scannedUpTo)` so extending once the write finishes recovers
  // `complete: true`.
  const scannedUpToComplete = complete;
  let scannedUpTo = scanEnd;
  if (truncatedRead || skipOversizedLine) {
    complete = false;
    scannedUpTo = lastCompleteOffset;
  } else if (carry.length > 0) {
    const trimmedCarry = carry.toString("utf8").trim();
    if (trimmedCarry.length > 0) {
      let validTrailingJson = false;
      try {
        JSON.parse(trimmedCarry);
        validTrailingJson = true;
      } catch {
        validTrailingJson = false;
      }
      if (validTrailingJson) {
        processLine(carry);
      } else {
        complete = false;
      }
      scannedUpTo = lastCompleteOffset;
    }
  }
  return { envelopes: [...unresolved.values()], complete, scannedUpToComplete, scannedUpTo };
}

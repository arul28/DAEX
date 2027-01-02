import fs from "node:fs";
import { subagentProgressRow, SupersededProgressTracker, type SubagentProgressRow } from "../../../shared/chatSubagentProgressFold";
import { isSubagentPlaceholderSummary } from "../../../shared/chatSubagents";
import { parseTranscriptLineEnvelope } from "../../../shared/chatTranscript";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import {
  readCompressedHistoryFileSync,
  readHistoryFileRange,
  readHistoryFileSize,
} from "../storage/historyCompression";

/**
 * Reads a whole chat transcript in chunks, without the subagent progress that
 * a later row replaced (`SupersededProgressTracker`).
 *
 * The whole file as one string throws above 536,870,888 characters. A chat
 * that grew past that loaded as empty: its event numbers started again from an
 * old value, and the question it waited on was closed as "no longer active".
 */

const SYNC_CHUNK_BYTES = 4 * 1024 * 1024;
const ASYNC_CHUNK_BYTES = 1024 * 1024;
/** The most row text one read turns into events; what the single string allowed. */
const MAX_PARSED_BYTES = 512 * 1024 * 1024;

/** A row's start as the chat service writes it: `{ sessionId, timestamp, event: { type, … } }`. */
const SUBAGENT_ROW_START = /^\{"sessionId":"([^"\\]*)","timestamp":"[^"\\]*","event":\{"type":"(subagent[_.](?:started|progress|result|completed))"/;
const SUBAGENT_ROW_START_BYTES = 240;
/** What may follow the event in a row of this chat. A row with an owner of its own is a child thread's. */
const ROW_AFTER_EVENT = /^\}(?:,"sequence":\d+)?\}\s*$/;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/** The place after a JSON string that opens at `start`, or -1. */
function afterString(line: Buffer, start: number): number {
  for (let quote = line.indexOf(QUOTE, start + 1); quote >= 0; quote = line.indexOf(QUOTE, quote + 1)) {
    let slashes = 0;
    while (line[quote - 1 - slashes] === BACKSLASH) slashes += 1;
    if (slashes % 2 === 0) return quote + 1;
  }
  return -1;
}

/** The place after the JSON value that starts at `start`, or -1. */
function afterValue(line: Buffer, start: number): number {
  let depth = 0;
  for (let at = start; at < line.length; at += 1) {
    const byte = line[at]!;
    if (byte === QUOTE) {
      at = afterString(line, at) - 1;
      if (at < 0) return -1;
    } else if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
    } else if (byte === 0x7d || byte === 0x5d) {
      if (depth === 0) return at;
      depth -= 1;
    } else if (byte === 0x2c && depth === 0) {
      return at;
    } else {
      continue;
    }
    if (depth === 0) return at + 1;
  }
  return -1;
}

function jsonString(quoted: string): string | null {
  try {
    return String(JSON.parse(quoted));
  } catch {
    return null;
  }
}

/** Field names a reader treats apart: an id, or a value that is a state of its own. */
const FIELD_ROLES = new Map<string, "agentId" | "taskId" | "state" | "summary" | "usage">([
  ["agentId", "agentId"], ["taskId", "taskId"], ["standby", "state"], ["blockedReason", "state"],
  ["summary", "summary"], ["usage", "usage"],
]);

/**
 * What a stored row means to the progress fold, read from its bytes. Parsing
 * every row would cost seconds on a large chat, and most rows are dropped.
 * Null for any row it cannot place for certain; such a row is always kept.
 */
export function subagentProgressRowOfLine(line: Buffer, sessionId: string): SubagentProgressRow | null {
  const start = SUBAGENT_ROW_START.exec(line.toString("latin1", 0, Math.min(line.length, SUBAGENT_ROW_START_BYTES)));
  if (!start || start[1] !== sessionId) return null;
  const type = start[2]!;
  const mirror = type.startsWith("subagent.");
  let agentId: string | null = null;
  let taskId: string | null = null;
  // The fields the row has, as one number: 52 bits of a hash over their names.
  let fieldsHigh = 0;
  let fieldsLow = 0x811c9dc5;
  let states = "";
  let at = start[0].length;
  // After the event's `type`: `,"name":value` until the event closes.
  while (line[at] === 0x2c) {
    if (line[at + 1] !== QUOTE) return null;
    const nameEnd = line.indexOf(QUOTE, at + 2);
    if (nameEnd < 0 || line[nameEnd + 1] !== 0x3a) return null;
    const value = nameEnd + 2;
    const end = line[value] === QUOTE ? afterString(line, value) : afterValue(line, value);
    if (end < 0) return null;
    // A null field says nothing: a reader keeps the older value.
    if (line[value] !== 0x6e) {
      for (let index = at + 1; index <= nameEnd; index += 1) {
        fieldsLow = Math.imul(fieldsLow ^ line[index]!, 0x01000193) >>> 0;
        fieldsHigh = (Math.imul(fieldsHigh, 31) + line[index]!) & 0xfffff;
      }
      const role = nameEnd - at <= 15 ? FIELD_ROLES.get(line.toString("latin1", at + 2, nameEnd)) : undefined;
      if (role === "agentId" || role === "taskId") {
        const id = line[value] === QUOTE ? line.toString("latin1", value + 1, end - 1).trim() || null : null;
        if (role === "agentId") agentId = id;
        else taskId = id;
      } else if (role === "state") {
        states += `|${line.toString("latin1", value, end)}`;
      } else if (role === "summary") {
        const summary = line[value] === QUOTE ? jsonString(line.toString("utf8", value, end)) : "";
        if (summary === null) return null;
        states += !summary.trim() ? "|" : isSubagentPlaceholderSummary(summary) ? "|p" : "|s";
      } else if (role === "usage") {
        states += `|${line.toString("latin1", value, end).replace(/:[^,}]*/g, "")}`;
      }
    }
    at = end;
  }
  // Anything else after the event is a child thread's row, or a torn write with the next row on its line.
  if (line.length - at > 60 || !ROW_AFTER_EVENT.test(line.toString("latin1", at, line.length))) return null;
  const agentKey = agentId ?? (mirror ? null : taskId);
  if (!agentKey) return null;
  if (!type.endsWith("progress")) return { kind: "boundary", agentKey };
  return { kind: "progress", agentKey, shape: `${mirror ? "mirror" : ""}${fieldsHigh * 0x100000000 + fieldsLow}${states}` };
}

const SUBAGENT = Buffer.from("subagent");

/**
 * `subagentProgressRowOfLine` with a parse of the whole row, for a caller that
 * deletes rows by the answer. It also knows a row whose fields came in another order.
 */
export function parsedSubagentProgressRow(line: Buffer, sessionId: string): SubagentProgressRow | null {
  if (!line.includes(SUBAGENT)) return null;
  const envelope = parseTranscriptLineEnvelope(line.toString("utf8").trim(), sessionId);
  return envelope && !envelope.provenance ? subagentProgressRow(envelope.event) : null;
}

export type TranscriptFileRead = {
  /** Oldest first, without superseded progress. Only the newest ones when `tooLarge`. */
  envelopes: AgentChatEventEnvelope[];
  /** The highest sequence of any row of this chat, dropped rows included. */
  maxSequence: number;
  /** Some agent was still reporting progress when the file ends. */
  endsInProgress: boolean;
  malformed: boolean;
  /** More text than one read may hold: the oldest rows are left out. The sequences are still exact. */
  tooLarge: boolean;
};

type KeptRow = {
  envelope: AgentChatEventEnvelope | null;
  line: Buffer | null;
  /** What its parse added to the budget; nothing for a line not parsed yet. */
  bytes: number;
  superseded: boolean;
};

class TranscriptRowCollector {
  private rows: KeptRow[] = [];
  private readonly progress = new SupersededProgressTracker<KeptRow>();
  private carry: Buffer = Buffer.alloc(0);
  private parsedBytes = 0;
  private maxSequence = 0;
  private malformed = false;
  private tooLarge = false;
  private droppedRows = 0;

  constructor(
    private readonly sessionId: string,
    /** Rows it refuses are left out (their sequence still counts). */
    private readonly lineMayMatch?: (line: Buffer) => boolean,
  ) {}

  add(chunk: Buffer): void {
    const buffer = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    const firstRow = this.droppedRows + this.rows.length;
    let lineStart = 0;
    for (;;) {
      const newline = buffer.indexOf(0x0a, lineStart);
      if (newline < 0) break;
      this.addLine(buffer.subarray(lineStart, newline));
      lineStart = newline + 1;
    }
    this.releaseChunk(firstRow);
    this.carry = Buffer.from(buffer.subarray(lineStart));
  }

  finish(): TranscriptFileRead {
    if (this.carry.length > 0) this.addLine(this.carry);
    const envelopes: AgentChatEventEnvelope[] = [];
    for (const row of this.rows) {
      if (row.superseded) continue;
      const envelope = row.envelope ?? this.parse(row.line!);
      if (envelope) envelopes.push(envelope);
    }
    return {
      envelopes,
      maxSequence: this.maxSequence,
      endsInProgress: this.progress.hasOpenRun,
      malformed: this.malformed,
      tooLarge: this.tooLarge,
    };
  }

  private addLine(line: Buffer): void {
    if (line.length === 0) return;
    const progressRow = subagentProgressRowOfLine(line, this.sessionId);
    // Progress waits unparsed: a later row most likely replaces it.
    const sequence = progressRow?.kind === "progress" ? rowSequence(line) : null;
    if (sequence !== null) {
      this.maxSequence = Math.max(this.maxSequence, sequence);
      if (this.lineMayMatch?.(line) === false) return;
      this.keep({ envelope: null, line, bytes: 0, superseded: false }, progressRow);
      return;
    }
    if (this.lineMayMatch?.(line) === false) {
      this.maxSequence = Math.max(this.maxSequence, rowSequence(line) ?? 0);
      return;
    }
    const envelope = this.parse(line);
    if (!envelope) return;
    if (typeof envelope.sequence === "number") this.maxSequence = Math.max(this.maxSequence, envelope.sequence);
    const parsedRow = envelope.provenance ? null : subagentProgressRow(envelope.event);
    this.keep({ envelope, line: null, bytes: line.length, superseded: false }, parsedRow?.kind === "boundary" ? parsedRow : progressRow);
    this.parsedBytes += line.length;
    if (this.parsedBytes > MAX_PARSED_BYTES) this.dropOldestHalf();
  }

  private keep(row: KeptRow, progressRow: SubagentProgressRow | null): void {
    const replaced = this.progress.note(progressRow, row);
    if (replaced) {
      replaced.superseded = true;
      replaced.line = null;
    }
    this.rows.push(row);
  }

  /** The newest rows are what a chat needs to go on: what waits, what was sent. */
  private dropOldestHalf(): void {
    this.tooLarge = true;
    let first = 0;
    while (this.parsedBytes > MAX_PARSED_BYTES / 2 && first < this.rows.length - 1) {
      this.parsedBytes -= this.rows[first]!.bytes;
      first += 1;
    }
    this.rows = this.rows.slice(first);
    this.droppedRows += first;
  }

  /** A kept line must not hold its whole chunk in memory. */
  private releaseChunk(firstRow: number): void {
    for (let index = Math.max(0, firstRow - this.droppedRows); index < this.rows.length; index += 1) {
      const row = this.rows[index]!;
      if (row.line) row.line = Buffer.from(row.line);
    }
  }

  private parse(line: Buffer): AgentChatEventEnvelope | null {
    const trimmed = line.toString("utf8").trim();
    if (!trimmed) return null;
    return parseTranscriptLineEnvelope(trimmed, this.sessionId, () => {
      this.malformed = true;
    });
  }
}

const SEQUENCE_FIELD = Buffer.from(',"sequence":');

/** A row's own sequence, without a parse. It follows the event, and only `provenance` can follow it. */
function rowSequence(line: Buffer): number | null {
  const at = line.lastIndexOf(SEQUENCE_FIELD);
  if (at < 0) return null;
  const digits = at + SEQUENCE_FIELD.length;
  const match = /^(\d+)[,}]/.exec(line.toString("latin1", digits, digits + 20));
  return match ? Number(match[1]) : null;
}

/** Throws on a file that cannot be read, as `readHistoryFileSync` does. */
export function readTranscriptFileSync(transcriptPath: string, sessionId: string): TranscriptFileRead {
  const collector = new TranscriptRowCollector(sessionId);
  if (transcriptPath.endsWith(".gz")) {
    const whole = readCompressedHistoryFileSync(transcriptPath);
    for (let offset = 0; offset < whole.length; offset += SYNC_CHUNK_BYTES) {
      collector.add(whole.subarray(offset, offset + SYNC_CHUNK_BYTES));
    }
    return collector.finish();
  }
  const fd = fs.openSync(transcriptPath, "r");
  try {
    // Reused for every chunk: the collector copies what it keeps.
    const chunk = Buffer.allocUnsafe(Math.min(SYNC_CHUNK_BYTES, fs.fstatSync(fd).size + 1));
    for (;;) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      collector.add(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return collector.finish();
}

type TranscriptFileReadOptions = {
  /** Stop at the initial size for hydration, which independently checks for changes. */
  snapshot?: boolean;
  lineMayMatch?: (line: Buffer) => boolean;
  /** Read only the newest bytes, from the first whole row in them. */
  newestBytes?: number;
  signal?: AbortSignal;
};

/** Which file is at this path now, so that a reader sees when a rewrite put another one there. */
async function fileIdentity(transcriptPath: string): Promise<string> {
  const stat = await fs.promises.stat(transcriptPath);
  return `${stat.dev}:${stat.ino}`;
}

/**
 * `readTranscriptFileSync` for a caller that can wait: other work runs between
 * chunks. Unless snapshot is set, rows appended are read too, up to the moment it
 * returns. A file that is rewritten meanwhile (`compactTranscriptFile`) is
 * read again from its start.
 */
export async function readTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  options: TranscriptFileReadOptions = {},
): Promise<TranscriptFileRead> {
  for (let attempt = 1; ; attempt += 1) {
    const identity = await fileIdentity(transcriptPath);
    const read = await readTranscriptFileOnce(transcriptPath, sessionId, options);
    if (await fileIdentity(transcriptPath) === identity) return read;
    if (attempt >= 3) throw new Error("chat_history_changed_during_read");
  }
}

async function readTranscriptFileOnce(
  transcriptPath: string,
  sessionId: string,
  options: TranscriptFileReadOptions,
): Promise<TranscriptFileRead> {
  const collector = new TranscriptRowCollector(sessionId, options.lineMayMatch);
  let size = await readHistoryFileSize(transcriptPath);
  // One byte early, so a window that starts exactly on a row keeps that row.
  let offset = options.newestBytes == null ? 0 : Math.max(0, size - options.newestBytes - 1);
  let insideFirstRow = offset > 0;
  for (;;) {
    if (offset >= size) {
      if (options.snapshot) return collector.finish();
      size = await readHistoryFileSize(transcriptPath);
      if (offset >= size) return collector.finish();
    }
    options.signal?.throwIfAborted();
    let chunk = await readHistoryFileRange(
      transcriptPath,
      offset,
      Math.min(ASYNC_CHUNK_BYTES, size - offset),
      options.signal,
    );
    if (chunk.length === 0) return collector.finish();
    offset += chunk.length;
    if (insideFirstRow) {
      const newline = chunk.indexOf(0x0a);
      if (newline < 0) continue;
      chunk = chunk.subarray(newline + 1);
      insideFirstRow = false;
    }
    collector.add(chunk);
  }
}

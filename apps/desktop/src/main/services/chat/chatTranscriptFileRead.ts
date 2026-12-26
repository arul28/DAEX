import fs from "node:fs";
import { SupersededProgressTracker, type SubagentProgressRow } from "../../../shared/chatSubagentProgressFold";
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
const AGENT_ID_FIELD = /,"agentId":"((?:[^"\\]|\\.)+)"/;
const TASK_ID_FIELD = /,"taskId":"((?:[^"\\]|\\.)+)"/;
const ROW_END_SEQUENCE = /"sequence":(\d+)\}\s*$/;
const PROVENANCE_FIELD = Buffer.from('"provenance":');
const ROW_OPEN = Buffer.from('{"sessionId":"');
const WORKFLOW_TREE_FIELD = Buffer.from('"workflowProgress":');
/** The fields a reader keeps from an older progress row when a newer one lacks them. */
const PROGRESS_SHAPE_FIELDS = [
  '"agentId":', '"parentAgentId":', '"provider":', '"agentType":', '"model":', '"reasoningEffort":', '"label":',
  '"parentToolUseId":"', '"description":', '"summary":""', '"usage":', '"totalTokens":', '"toolUses":',
  '"durationMs":', '"costUsd":', '"lastToolName":', '"taskType":', '"workflowName":', '"spawnDepth":',
  '"resourceLinks":', '"turnId":',
] as const;
const PROGRESS_STATE_FIELDS = /"(?:standby|blockedReason)":(?:true|false|null|"(?:[^"\\]|\\.)*")/g;

/**
 * What a stored row means to the progress fold, read from its bytes. Parsing
 * every row would cost seconds on a large chat, and most rows are dropped.
 * Null for any row it cannot place for certain; such a row is always kept.
 */
export function subagentProgressRowOfLine(line: Buffer, sessionId: string): SubagentProgressRow | null {
  const start = SUBAGENT_ROW_START.exec(line.toString("latin1", 0, Math.min(line.length, SUBAGENT_ROW_START_BYTES)));
  // A row with an owner of its own is a child thread's, hidden from this chat.
  if (!start || start[1] !== sessionId || line.includes(PROVENANCE_FIELD)) return null;
  // A torn write with the next row on the same line.
  if (line.indexOf(ROW_OPEN, 1) >= 0) return null;
  const type = start[2]!;
  // The workflow tree repeats the same field names for each of its agents.
  const tree = line.indexOf(WORKFLOW_TREE_FIELD);
  const head = line.toString("latin1", 0, tree >= 0 ? tree : line.length);
  const mirror = type.startsWith("subagent.");
  const agentKey = (AGENT_ID_FIELD.exec(head) ?? (mirror ? null : TASK_ID_FIELD.exec(head)))?.[1];
  if (!agentKey) return null;
  if (!type.endsWith("progress")) return { kind: "boundary", agentKey };
  if (mirror) return { kind: "progress", agentKey, shape: "mirror" };
  let fields = tree >= 0 ? 1 : 0;
  for (const field of PROGRESS_SHAPE_FIELDS) fields = fields * 2 + (head.includes(field) ? 1 : 0);
  return { kind: "progress", agentKey, shape: `${fields}|${head.match(PROGRESS_STATE_FIELDS)?.join() ?? ""}` };
}

export type TranscriptFileRead = {
  /** Oldest first, without superseded progress. Empty when `tooLarge`. */
  envelopes: AgentChatEventEnvelope[];
  /** The highest sequence of any row of this chat, dropped rows included. */
  maxSequence: number;
  /** Some agent was still reporting progress when the file ends (true when not known). */
  endsInProgress: boolean;
  malformed: boolean;
  /** More text than one read may hold. The sequences are still exact. */
  tooLarge: boolean;
};

type KeptRow = { envelope: AgentChatEventEnvelope | null; line: Buffer | null; superseded: boolean };

class TranscriptRowCollector {
  private rows: KeptRow[] = [];
  private readonly progress = new SupersededProgressTracker<KeptRow>();
  private carry: Buffer = Buffer.alloc(0);
  private parsedBytes = 0;
  private maxSequence = 0;
  private malformed = false;
  private tooLarge = false;

  constructor(
    private readonly sessionId: string,
    /** Rows it refuses are left out (their sequence still counts when the row ends with it). */
    private readonly lineMayMatch?: (line: Buffer) => boolean,
  ) {}

  add(chunk: Buffer): void {
    const buffer = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    const firstRow = this.rows.length;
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
      envelopes: this.tooLarge ? [] : envelopes,
      maxSequence: this.maxSequence,
      endsInProgress: this.tooLarge || this.progress.hasOpenRun,
      malformed: this.malformed,
      tooLarge: this.tooLarge,
    };
  }

  private addLine(line: Buffer): void {
    if (line.length === 0) return;
    const progressRow = subagentProgressRowOfLine(line, this.sessionId);
    // Progress waits unparsed: a later row most likely replaces it.
    const sequence = progressRow?.kind === "progress" ? rowEndSequence(line) : null;
    if (sequence !== null) {
      this.maxSequence = Math.max(this.maxSequence, sequence);
      if (this.tooLarge || this.lineMayMatch?.(line) === false) return;
      this.keep({ envelope: null, line, superseded: false }, progressRow);
      return;
    }
    if (this.tooLarge || this.lineMayMatch?.(line) === false) {
      this.maxSequence = Math.max(this.maxSequence, rowEndSequence(line) ?? 0);
      return;
    }
    this.parsedBytes += line.length;
    if (this.parsedBytes > MAX_PARSED_BYTES) {
      this.tooLarge = true;
      this.rows = [];
      this.maxSequence = Math.max(this.maxSequence, rowEndSequence(line) ?? 0);
      return;
    }
    const envelope = this.parse(line);
    if (!envelope) return;
    if (typeof envelope.sequence === "number") this.maxSequence = Math.max(this.maxSequence, envelope.sequence);
    this.keep({ envelope, line: null, superseded: false }, progressRow);
  }

  private keep(row: KeptRow, progressRow: SubagentProgressRow | null): void {
    const replaced = this.progress.note(progressRow, row);
    if (replaced) {
      replaced.superseded = true;
      replaced.line = null;
    }
    this.rows.push(row);
  }

  /** A kept line must not hold its whole chunk in memory. */
  private releaseChunk(firstRow: number): void {
    for (let index = firstRow; index < this.rows.length; index += 1) {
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

function rowEndSequence(line: Buffer): number | null {
  const match = ROW_END_SEQUENCE.exec(line.toString("latin1", Math.max(0, line.length - 48)));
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

/**
 * `readTranscriptFileSync` for a caller that can wait: other work runs between
 * chunks. Rows written while it reads are read too, up to the moment it
 * returns.
 */
export async function readTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  options: {
    lineMayMatch?: (line: Buffer) => boolean;
    /** Read only the newest bytes, from the first whole row in them. */
    newestBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<TranscriptFileRead> {
  const collector = new TranscriptRowCollector(sessionId, options.lineMayMatch);
  let size = await readHistoryFileSize(transcriptPath);
  // One byte early, so a window that starts exactly on a row keeps that row.
  let offset = options.newestBytes == null ? 0 : Math.max(0, size - options.newestBytes - 1);
  let insideFirstRow = offset > 0;
  for (;;) {
    if (offset >= size) {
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

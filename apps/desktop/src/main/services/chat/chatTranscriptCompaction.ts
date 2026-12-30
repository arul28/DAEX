import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SupersededProgressTracker } from "../../../shared/chatSubagentProgressFold";
import { parseTranscriptLineEnvelope } from "../../../shared/chatTranscript";
import { startsNewProviderContext } from "../../../shared/compactFirst";
import { parsedSubagentProgressRow, subagentProgressRowOfLine } from "./chatTranscriptFileRead";

/**
 * Takes superseded and non-persistent noise rows out of large transcript files:
 *
 * 1. Superseded `subagent_progress` rows (`SupersededProgressTracker`).
 * 2. Transient `activity` and `codex_moderation_metadata` rows (ignored by
 *    every client on reload; never drops the file's final highest-sequence row).
 * 3. Superseded mid-turn `codex_token_usage` rows within a boundary-delimited
 *    segment when the later row preserves context occupancy, window, and threadId.
 * 4. Superseded cumulative `turn_diagnostics` snapshots within the same turn
 *    when moderationChecks and optionalIntegrationFailures are monotonic.
 * 5. Superseded intermediate `command` (`status: "running"`) streaming delta
 *    rows for an `itemId` once a later terminal (`completed`/`failed`, non-tail)
 *    row lands, keeping the initial `item/started` anchor row intact.
 *
 * Every other byte stays as it is.
 */

/** A smaller file loads in a few hundredths of a second as it is. */
export const COMPACT_MIN_FILE_BYTES = 8 * 1024 * 1024;
/** A rewrite must free at least this share of the file: clients read the chat again after it. */
const COMPACT_MIN_SHARE = 0.3;
export const COMPACT_TEMP_SUFFIX = ".compact.tmp";
const READ_CHUNK_BYTES = 1024 * 1024;
const SAMPLES = 8;
const SAMPLE_BYTES = 64 * 1024;

type ByteRange = { start: number; end: number };

/** Zero-copy ASCII byte probes for candidate compactable rows during sampling. */
const SAMPLE_PREFIX_MARKERS = [
  Buffer.from('"type":"activity"'),
  Buffer.from('"type":"codex_moderation_metadata"'),
  Buffer.from('"type":"codex_token_usage"'),
  Buffer.from('"type":"turn_diagnostics"'),
] as const;
const SAMPLE_TYPE_COMMAND_MARKER = Buffer.from('"type":"command"');
const SAMPLE_STATUS_RUNNING_MARKER = Buffer.from('"status":"running"');

const TOKEN_USAGE_SEGMENT_BOUNDARY_TYPES = new Set([
  "done",
  "context_compact",
  "codex_context_compaction",
]);

function lineLooksCompactable(line: Buffer, sessionId: string): boolean {
  if (subagentProgressRowOfLine(line, sessionId)?.kind === "progress") return true;
  const prefix = line.subarray(0, Math.min(line.length, 1024));
  for (const marker of SAMPLE_PREFIX_MARKERS) {
    if (prefix.includes(marker)) return true;
  }
  // `command` rows serialize `output` before `status`, so `"status":"running"`
  // sits past byte 1024 on large streaming deltas: probe the full line buffer.
  if (prefix.includes(SAMPLE_TYPE_COMMAND_MARKER) && line.includes(SAMPLE_STATUS_RUNNING_MARKER)) {
    return true;
  }
  return false;
}

/** Hands out whole lines with their place in the file. An unfinished last line is never handed out. */
class LineSplitter {
  private rest: Buffer[] = [];
  private restBytes = 0;

  constructor(private readonly onLine: (line: Buffer, start: number, end: number) => void) {}

  /** `chunkStart` is the chunk's place in the file. */
  add(chunk: Buffer, chunkStart: number): void {
    let lineStart = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, lineStart);
      if (newline < 0) break;
      const start = chunkStart + lineStart - this.restBytes;
      const tail = chunk.subarray(lineStart, newline);
      this.onLine(this.rest.length ? Buffer.concat([...this.rest, tail]) : tail, start, chunkStart + newline + 1);
      this.rest = [];
      this.restBytes = 0;
      lineStart = newline + 1;
    }
    if (lineStart === chunk.length) return;
    this.rest.push(Buffer.from(chunk.subarray(lineStart)));
    this.restBytes += chunk.length - lineStart;
  }
}

async function readAt(file: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** Rows added after the copy; there are few or none. */
function readFrom(filePath: string, position: number, length: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, length, position));
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether removable noise fills a meaningful share of the file, from a few samples. */
async function samplesAsCompactable(file: fs.promises.FileHandle, size: number, sessionId: string): Promise<boolean> {
  let sampled = 0;
  let compactable = 0;
  for (let index = 0; index < SAMPLES; index += 1) {
    const start = Math.floor(((size - SAMPLE_BYTES) * index) / (SAMPLES - 1));
    let partial = start > 0;
    new LineSplitter((line) => {
      if (partial) {
        partial = false;
        return;
      }
      sampled += line.length;
      if (lineLooksCompactable(line, sessionId)) compactable += line.length;
    }).add(await readAt(file, start, SAMPLE_BYTES), start);
  }
  return sampled > 0 && compactable / sampled >= COMPACT_MIN_SHARE / 2;
}

type TrackedTokenUsage = {
  range: ByteRange;
  hasLastInputTokens: boolean;
  hasContextWindow: boolean;
  hasThreadId: boolean;
};

type TrackedTurnDiagnostics = {
  range: ByteRange;
  moderationChecks: number;
  integrations: Set<string>;
};

const MAX_TRACKED_COMMAND_OUTPUT_CHARS = 64 * 1024;

type TrackedCommandRunning = {
  /** First `running` row (`item/started`) kept to preserve timeline order, createdAt, command, and cwd. */
  anchorSeen: boolean;
  /** Exact output replay would accumulate across all running rows (bounded to MAX_TRACKED_COMMAND_OUTPUT_CHARS). */
  accumulatedOutput: string;
  /** Prefix accumulated before any running-cap compacted chunk (for Codex 4 KB–16 KB verification). */
  uncompactedPrefix: string;
  /** True once any running row carried a running-cap compacted output notice. */
  sawCompactedRunningChunk: boolean;
  /** True once accumulated running output exceeded MAX_TRACKED_COMMAND_OUTPUT_CHARS. */
  outputOverflowed: boolean;
  /** Intermediate `running` streaming delta rows eligible to drop once a terminal row proves coverage. */
  deltas: Array<{
    range: ByteRange;
    hasOutput: boolean;
    hasRealCommand: boolean;
    hasCwd: boolean;
    isSyntheticCodexDelta: boolean;
  }>;
};

function isRealCommandText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== "command";
}

function isCompactedCommandOutput(output: string): boolean {
  return output.startsWith("[DAEX] Large command output was shortened")
    || output.startsWith("[ADE] Large command output was shortened");
}

function appendTrackedCommandOutput(
  tracked: TrackedCommandRunning,
  chunk: string,
  mode: unknown,
): void {
  if (isCompactedCommandOutput(chunk)) {
    tracked.sawCompactedRunningChunk = true;
  }
  if (mode === "whole") {
    if (chunk.length > MAX_TRACKED_COMMAND_OUTPUT_CHARS) {
      tracked.accumulatedOutput = "";
      tracked.outputOverflowed = true;
    } else {
      tracked.accumulatedOutput = chunk;
      tracked.outputOverflowed = false;
    }
    if (!tracked.sawCompactedRunningChunk && chunk.length <= MAX_TRACKED_COMMAND_OUTPUT_CHARS) {
      tracked.uncompactedPrefix = chunk;
    }
    return;
  }
  if (mode === "tail" || !chunk.length || tracked.outputOverflowed) return;
  const existing = tracked.accumulatedOutput;
  let next: string;
  if (!existing.length) {
    next = chunk;
  } else if (chunk.length >= existing.length && chunk.startsWith(existing)) {
    next = chunk;
  } else {
    next = `${existing}${chunk}`;
  }
  if (next.length > MAX_TRACKED_COMMAND_OUTPUT_CHARS) {
    tracked.accumulatedOutput = "";
    tracked.outputOverflowed = true;
  } else {
    tracked.accumulatedOutput = next;
    if (!tracked.sawCompactedRunningChunk) {
      tracked.uncompactedPrefix = next;
    }
  }
}

function diagnosticIntegrationKeys(failures: unknown): Set<string> {
  const keys = new Set<string>();
  if (!Array.isArray(failures)) return keys;
  for (const item of failures) {
    if (item && typeof item === "object" && typeof (item as { integration?: unknown }).integration === "string") {
      keys.add((item as { integration: string }).integration);
    }
  }
  return keys;
}

/** Each row is parsed: a row goes for good, so its first bytes are not proof enough. */
async function supersededRanges(file: fs.promises.FileHandle, sessionId: string): Promise<ByteRange[]> {
  const progressTracker = new SupersededProgressTracker<ByteRange>();
  const tokenUsageByTurn = new Map<string, TrackedTokenUsage>();
  const diagnosticsByTurn = new Map<string, TrackedTurnDiagnostics>();
  const runningCommandsByItem = new Map<string, TrackedCommandRunning>();
  const ranges: ByteRange[] = [];
  const highestSeq = {
    seq: -1,
    range: null as ByteRange | null,
    unconditionalDrop: false,
  };
  const noteSequence = (seq: unknown, range: ByteRange, unconditionalDrop: boolean): void => {
    if (typeof seq === "number" && Number.isFinite(seq) && seq >= highestSeq.seq) {
      highestSeq.seq = seq;
      highestSeq.range = range;
      highestSeq.unconditionalDrop = unconditionalDrop;
    }
  };

  const lines = new LineSplitter((line, start, end) => {
    const range: ByteRange = { start, end };

    const subagentRow = parsedSubagentProgressRow(line, sessionId);
    const supersededProgress = progressTracker.note(subagentRow, range);
    if (supersededProgress) ranges.push(supersededProgress);
    if (subagentRow) {
      const subEnv = parseTranscriptLineEnvelope(line.toString("utf8"));
      if (subEnv && subEnv.sessionId === sessionId) noteSequence(subEnv.sequence, range, false);
      return;
    }

    const env = parseTranscriptLineEnvelope(line.toString("utf8"));
    if (!env || env.sessionId !== sessionId) return;
    if (env.provenance) {
      noteSequence(env.sequence, range, false);
      return;
    }
    const ev = env.event;

    if (ev.type === "activity" || ev.type === "codex_moderation_metadata") {
      ranges.push(range);
      noteSequence(env.sequence, range, true);
      return;
    }
    noteSequence(env.sequence, range, false);

    if (TOKEN_USAGE_SEGMENT_BOUNDARY_TYPES.has(ev.type) || startsNewProviderContext(ev)) {
      tokenUsageByTurn.clear();
    }
    if (ev.type === "done" || ev.type === "user_message") {
      diagnosticsByTurn.delete("__session_startup__");
    }

    if (ev.type === "codex_token_usage") {
      const turnKey = ev.turnId?.trim() || "__none__";
      const hasLastInputTokens =
        typeof ev.usage?.last?.inputTokens === "number"
        && Number.isFinite(ev.usage.last.inputTokens)
        && ev.usage.last.inputTokens >= 0;
      const hasContextWindow = typeof ev.usage?.modelContextWindow === "number" && ev.usage.modelContextWindow > 0;
      const hasThreadId = typeof ev.usage?.threadId === "string" && ev.usage.threadId.trim().length > 0;
      const prev = tokenUsageByTurn.get(turnKey);
      if (
        prev
        && (!prev.hasLastInputTokens || hasLastInputTokens)
        && (!prev.hasContextWindow || hasContextWindow)
        && (!prev.hasThreadId || hasThreadId)
      ) {
        ranges.push(prev.range);
      }
      tokenUsageByTurn.set(turnKey, { range, hasLastInputTokens, hasContextWindow, hasThreadId });
      return;
    }

    if (ev.type === "turn_diagnostics") {
      const turnKey = ev.turnId?.trim() || "__session_startup__";
      const moderationChecks = typeof ev.moderationChecks === "number" ? ev.moderationChecks : 0;
      const integrations = diagnosticIntegrationKeys(ev.optionalIntegrationFailures);
      const prev = diagnosticsByTurn.get(turnKey);
      if (
        prev
        && moderationChecks >= prev.moderationChecks
        && [...prev.integrations].every((key) => integrations.has(key))
      ) {
        ranges.push(prev.range);
      }
      diagnosticsByTurn.set(turnKey, { range, moderationChecks, integrations });
      return;
    }

    if (ev.type === "command" && typeof ev.itemId === "string" && ev.itemId.length > 0) {
      if (ev.status === "running") {
        const output = typeof ev.output === "string" ? ev.output : "";
        let tracked = runningCommandsByItem.get(ev.itemId);
        if (!tracked) {
          tracked = {
            anchorSeen: true,
            accumulatedOutput: "",
            uncompactedPrefix: "",
            sawCompactedRunningChunk: false,
            outputOverflowed: false,
            deltas: [],
          };
          runningCommandsByItem.set(ev.itemId, tracked);
          appendTrackedCommandOutput(tracked, output, ev.outputMode);
        } else {
          appendTrackedCommandOutput(tracked, output, ev.outputMode);
          tracked.deltas.push({
            range,
            hasOutput: output.length > 0,
            hasRealCommand: isRealCommandText(ev.command),
            hasCwd: typeof ev.cwd === "string" && ev.cwd.trim().length > 0,
            isSyntheticCodexDelta: ev.command === "command",
          });
        }
      } else if (ev.status === "completed" || ev.status === "failed") {
        const tracked = runningCommandsByItem.get(ev.itemId);
        runningCommandsByItem.delete(ev.itemId);
        if (tracked && tracked.deltas.length > 0 && ev.outputMode !== "tail") {
          const terminalOutput = typeof ev.output === "string" ? ev.output : "";
          const terminalHasOutput = terminalOutput.length > 0;
          const terminalHasRealCommand = isRealCommandText(ev.command);
          const terminalHasCwd = typeof ev.cwd === "string" && ev.cwd.trim().length > 0;
          const deltasWithOutput = tracked.deltas.filter((delta) => delta.hasOutput);
          const allOutputDeltasSyntheticCodex = deltasWithOutput.every((delta) => delta.isSyntheticCodexDelta);
          // Only drop running output rows when replay replacement semantics are
          // proven: explicit `outputMode: "whole"`, exact prefix coverage matching
          // `mergeWorkLogOutput`, or Codex synthetic deltas superseded by a real
          // terminal row that covers the uncompacted prefix or compacted full output.
          // Append-only providers (e.g. Copilot background-shell reads) stay intact.
          const terminalCoversPriorOutput =
            deltasWithOutput.length === 0
            || ev.outputMode === "whole"
            || (!tracked.outputOverflowed && terminalOutput.startsWith(tracked.accumulatedOutput))
            || (
              allOutputDeltasSyntheticCodex
              && terminalHasRealCommand
              && terminalHasOutput
              && (
                isCompactedCommandOutput(terminalOutput)
                || (
                  tracked.sawCompactedRunningChunk
                  && !tracked.outputOverflowed
                  && terminalOutput.startsWith(tracked.uncompactedPrefix)
                )
              )
            );
          if (terminalCoversPriorOutput) {
            for (const delta of tracked.deltas) {
              if (delta.hasOutput && !terminalHasOutput) continue;
              if (delta.hasRealCommand && !terminalHasRealCommand) continue;
              if (delta.hasCwd && !terminalHasCwd) continue;
              ranges.push(delta.range);
            }
          }
        }
      }
    }
  });

  for (let position = 0; ;) {
    const chunk = await readAt(file, position, READ_CHUNK_BYTES);
    if (chunk.length === 0) break;
    lines.add(chunk, position);
    position += chunk.length;
  }

  // Never drop the highest-sequence valid row via unconditional deletion so
  // disk `maxSequence` fallback never regresses below what clients observed,
  // even when a trailing blank/malformed/foreign line follows it.
  if (highestSeq.unconditionalDrop && highestSeq.range) {
    const idx = ranges.findIndex(
      (r) => r.start === highestSeq.range!.start && r.end === highestSeq.range!.end,
    );
    if (idx >= 0) ranges.splice(idx, 1);
  }

  return ranges.sort((left, right) => left.start - right.start);
}

export type TranscriptCompaction = { beforeBytes: number; afterBytes: number };

/**
 * Rewrites the file without superseded/transient rows when that frees
 * `COMPACT_MIN_SHARE` or more. Every other byte stays as it is.
 *
 * The long part runs beside the chat's writes, which only add rows. `swap`
 * then calls `replace` while it holds the file's write lock: the rows added
 * meanwhile are copied and the new file takes the old one's place, all in one
 * step. `beforeReplace` runs in that step. A throw anywhere leaves the old file.
 */
export async function compactTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  swap: (replace: (beforeReplace: () => void) => TranscriptCompaction | null) => Promise<TranscriptCompaction | null>,
): Promise<TranscriptCompaction | null> {
  let source: fs.promises.FileHandle | null = await fs.promises.open(transcriptPath, "r");
  const temp = path.join(path.dirname(transcriptPath), `${path.basename(transcriptPath)}.${randomUUID()}${COMPACT_TEMP_SUFFIX}`);
  try {
    const before = await source.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < COMPACT_MIN_FILE_BYTES) return null;
    if (!await samplesAsCompactable(source, before.size, sessionId)) return null;
    const ranges = await supersededRanges(source, sessionId);
    const freed = ranges.reduce((total, range) => total + range.end - range.start, 0);
    if (freed < before.size * COMPACT_MIN_SHARE) return null;

    const target = await fs.promises.open(temp, "wx", before.mode);
    let position = 0;
    let next = 0;
    try {
      for (;;) {
        const chunk = await readAt(source, position, READ_CHUNK_BYTES);
        if (chunk.length === 0) break;
        const kept: Buffer[] = [];
        let from = position;
        const end = position + chunk.length;
        while (next < ranges.length && ranges[next]!.start < end) {
          const range = ranges[next]!;
          if (range.start > from) kept.push(chunk.subarray(from - position, range.start - position));
          from = Math.max(from, range.end);
          if (range.end > end) break;
          next += 1;
        }
        if (from < end) kept.push(chunk.subarray(from - position));
        if (kept.length) await target.appendFile(Buffer.concat(kept));
        position = end;
      }
      await target.sync();
    } finally {
      await target.close();
    }

    // Windows does not replace a file that is open.
    await source.close();
    source = null;
    return await swap((beforeReplace) => {
      const size = (): number | null => {
        const current = fs.statSync(transcriptPath);
        const sameDev = current.dev === before.dev || current.dev === 0 || before.dev === 0;
        return current.ino === before.ino && sameDev && current.size >= position ? current.size : null;
      };
      if (size() === null) return null;
      beforeReplace();
      // The size last: nothing may come between the copy of the newest rows and the swap.
      const beforeBytes = size();
      if (beforeBytes === null) return null;
      if (beforeBytes > position) {
        fs.appendFileSync(temp, readFrom(transcriptPath, position, beforeBytes - position), { flush: true });
      }
      fs.renameSync(temp, transcriptPath);
      return { beforeBytes, afterBytes: fs.statSync(transcriptPath).size };
    });
  } finally {
    await source?.close();
    await fs.promises.rm(temp, { force: true });
  }
}

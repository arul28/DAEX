import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SupersededProgressTracker } from "../../../shared/chatSubagentProgressFold";
import { subagentProgressRowOfLine } from "./chatTranscriptFileRead";

/**
 * Takes superseded subagent progress out of a transcript file.
 *
 * Readers skip those rows (`SupersededProgressTracker`), but they still pass
 * over their bytes: a chat with 588 MB of them took 5 seconds to load. New
 * chats save little progress (`subagentProgressSaveLimiter`); this is for the
 * files from before that, and for chats that run for weeks.
 */

/** A smaller file loads in a few hundredths of a second as it is. */
export const COMPACT_MIN_FILE_BYTES = 8 * 1024 * 1024;
/** A rewrite must free at least this share of the file: clients read the chat again after it. */
const COMPACT_MIN_SHARE = 0.5;
const READ_CHUNK_BYTES = 1024 * 1024;
const SAMPLES = 8;
const SAMPLE_BYTES = 64 * 1024;

type ByteRange = { start: number; end: number };

/** Calls `onLine` for each whole line; returns the unfinished rest. `chunkStart` is the chunk's place in the file. */
function forEachLine(
  carry: Buffer,
  chunk: Buffer,
  chunkStart: number,
  onLine: (line: Buffer, start: number, end: number) => void,
): Buffer {
  const buffer = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
  const bufferStart = chunkStart - carry.length;
  let lineStart = 0;
  for (;;) {
    const newline = buffer.indexOf(0x0a, lineStart);
    if (newline < 0) return Buffer.from(buffer.subarray(lineStart));
    onLine(buffer.subarray(lineStart, newline), bufferStart + lineStart, bufferStart + newline + 1);
    lineStart = newline + 1;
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

/** Whether progress fills much of the file, from a few samples: most large chats are large for other reasons. */
async function samplesAsProgress(file: fs.promises.FileHandle, size: number, sessionId: string): Promise<boolean> {
  let sampled = 0;
  let progress = 0;
  for (let index = 0; index < SAMPLES; index += 1) {
    const start = Math.floor(((size - SAMPLE_BYTES) * index) / (SAMPLES - 1));
    let partial = start > 0;
    forEachLine(Buffer.alloc(0), await readAt(file, start, SAMPLE_BYTES), start, (line) => {
      if (partial) {
        partial = false;
        return;
      }
      sampled += line.length;
      if (subagentProgressRowOfLine(line, sessionId)?.kind === "progress") progress += line.length;
    });
  }
  return sampled > 0 && progress / sampled >= COMPACT_MIN_SHARE / 2;
}

async function supersededRanges(file: fs.promises.FileHandle, sessionId: string): Promise<ByteRange[]> {
  const tracker = new SupersededProgressTracker<ByteRange>();
  const ranges: ByteRange[] = [];
  let carry: Buffer = Buffer.alloc(0);
  for (let position = 0; ;) {
    const chunk = await readAt(file, position, READ_CHUNK_BYTES);
    if (chunk.length === 0) break;
    carry = forEachLine(carry, chunk, position, (line, start, end) => {
      const row = subagentProgressRowOfLine(line, sessionId);
      const superseded = row && tracker.note(row, { start, end });
      if (superseded) ranges.push(superseded);
    });
    position += chunk.length;
  }
  return ranges.sort((left, right) => left.start - right.start);
}

/**
 * Rewrites the file without superseded progress when that frees half of it or
 * more. Every other byte stays as it is. The caller holds the file's write
 * lock; rows that another process adds meanwhile are copied too.
 *
 * `beforeReplace` runs right before the new file takes the old one's place, in
 * the same step. A throw there, or anywhere, leaves the old file.
 */
export async function compactTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  beforeReplace: () => void,
): Promise<{ beforeBytes: number; afterBytes: number } | null> {
  let source: fs.promises.FileHandle | null = await fs.promises.open(transcriptPath, "r");
  const temp = path.join(path.dirname(transcriptPath), `${path.basename(transcriptPath)}.${randomUUID()}.compact.tmp`);
  try {
    const before = await source.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < COMPACT_MIN_FILE_BYTES) return null;
    if (!await samplesAsProgress(source, before.size, sessionId)) return null;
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
    // From here on nothing else of this process runs until the swap.
    const current = fs.statSync(transcriptPath);
    if (current.ino !== before.ino || current.dev !== before.dev || current.size < position) return null;
    if (current.size > position) fs.appendFileSync(temp, readFrom(transcriptPath, position, current.size - position));
    beforeReplace();
    fs.renameSync(temp, transcriptPath);
    return { beforeBytes: current.size, afterBytes: fs.statSync(transcriptPath).size };
  } finally {
    await source?.close();
    await fs.promises.rm(temp, { force: true });
  }
}

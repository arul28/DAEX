import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SupersededProgressTracker } from "../../../shared/chatSubagentProgressFold";
import { parsedSubagentProgressRow, subagentProgressRowOfLine } from "./chatTranscriptFileRead";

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
export const COMPACT_TEMP_SUFFIX = ".compact.tmp";
const READ_CHUNK_BYTES = 1024 * 1024;
const SAMPLES = 8;
const SAMPLE_BYTES = 64 * 1024;

type ByteRange = { start: number; end: number };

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

/** Whether progress fills much of the file, from a few samples: most large chats are large for other reasons. */
async function samplesAsProgress(file: fs.promises.FileHandle, size: number, sessionId: string): Promise<boolean> {
  let sampled = 0;
  let progress = 0;
  for (let index = 0; index < SAMPLES; index += 1) {
    const start = Math.floor(((size - SAMPLE_BYTES) * index) / (SAMPLES - 1));
    let partial = start > 0;
    new LineSplitter((line) => {
      if (partial) {
        partial = false;
        return;
      }
      sampled += line.length;
      if (subagentProgressRowOfLine(line, sessionId)?.kind === "progress") progress += line.length;
    }).add(await readAt(file, start, SAMPLE_BYTES), start);
  }
  return sampled > 0 && progress / sampled >= COMPACT_MIN_SHARE / 2;
}

/** Each row is parsed: a row goes for good, so its first bytes are not proof enough. */
async function supersededRanges(file: fs.promises.FileHandle, sessionId: string): Promise<ByteRange[]> {
  const tracker = new SupersededProgressTracker<ByteRange>();
  const ranges: ByteRange[] = [];
  const lines = new LineSplitter((line, start, end) => {
    const superseded = tracker.note(parsedSubagentProgressRow(line, sessionId), { start, end });
    if (superseded) ranges.push(superseded);
  });
  for (let position = 0; ;) {
    const chunk = await readAt(file, position, READ_CHUNK_BYTES);
    if (chunk.length === 0) break;
    lines.add(chunk, position);
    position += chunk.length;
  }
  return ranges.sort((left, right) => left.start - right.start);
}

export type TranscriptCompaction = { beforeBytes: number; afterBytes: number };

/**
 * Rewrites the file without superseded progress when that frees half of it or
 * more. Every other byte stays as it is.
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
    return await swap((beforeReplace) => {
      const size = (): number | null => {
        const current = fs.statSync(transcriptPath);
        return current.ino === before.ino && current.dev === before.dev && current.size >= position ? current.size : null;
      };
      if (size() === null) return null;
      beforeReplace();
      // The size last: nothing may come between the copy of the newest rows and the swap.
      const beforeBytes = size();
      if (beforeBytes === null) return null;
      if (beforeBytes > position) fs.appendFileSync(temp, readFrom(transcriptPath, position, beforeBytes - position));
      // Another process does not know the lock: what it wrote to the old file up to the swap comes along.
      const old = process.platform === "win32" ? null : fs.openSync(transcriptPath, "r");
      try {
        fs.renameSync(temp, transcriptPath);
        const late = old === null ? 0 : fs.fstatSync(old).size - beforeBytes;
        if (old !== null && late > 0) {
          const rows = Buffer.allocUnsafe(late);
          fs.appendFileSync(transcriptPath, rows.subarray(0, fs.readSync(old, rows, 0, late, beforeBytes)));
        }
      } finally {
        if (old !== null) fs.closeSync(old);
      }
      return { beforeBytes, afterBytes: fs.statSync(transcriptPath).size };
    });
  } finally {
    await source?.close();
    await fs.promises.rm(temp, { force: true });
  }
}

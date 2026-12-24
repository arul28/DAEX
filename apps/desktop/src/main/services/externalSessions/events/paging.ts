import fs from "node:fs";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { AgentChatEventEnvelope } from "../../../../shared/types";

/**
 * Paging model.
 *
 * A JSONL store is read in byte windows that end on a line boundary. A window
 * is converted whole, and pages are cut from its events newest-first. The
 * cursor names the window (`end`, an absolute byte offset, and `bytes`, its
 * size) and the first event already shown from it (`index`). When `index`
 * reaches 0 the next cursor names the window that ends where this one started
 * (`index: null` = from its end).
 *
 * Offsets are absolute, so appends to a live file never shift an older page.
 * Limits: a line longer than the window is skipped; a tool call and its result
 * that fall on either side of a window edge render as two rows.
 *
 * A provider that keeps rewound turns in its file also needs the live record
 * of the window (`leaf`), which only the newer window knows: see
 * `dropLeftBranches`.
 *
 * A non-file source (OpenCode export) pages by `index` alone (`end: null`).
 */
export type EventsCursor = {
  end: number | null;
  index: number | null;
  bytes?: number | null;
  leaf?: string | null;
};

export function encodeEventsCursor(cursor: EventsCursor): string {
  return Buffer.from(
    JSON.stringify({ v: 1, e: cursor.end, i: cursor.index, ...(cursor.bytes ? { b: cursor.bytes } : {}), ...(cursor.leaf !== undefined ? { l: cursor.leaf } : {}) }),
    "utf8",
  ).toString("base64url");
}

export function decodeEventsCursor(raw: string | null | undefined): EventsCursor | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8")) as Record<string, unknown>;
    if (!parsed || parsed.v !== 1) return null;
    const end = typeof parsed.e === "number" && Number.isInteger(parsed.e) && parsed.e >= 0 ? parsed.e : null;
    const index = typeof parsed.i === "number" && Number.isInteger(parsed.i) && parsed.i >= 0 ? parsed.i : null;
    const bytes = typeof parsed.b === "number" && Number.isInteger(parsed.b) && parsed.b > 0 ? parsed.b : null;
    if (end === null && index === null) return null;
    const leaf = parsed.l === null || typeof parsed.l === "string" ? parsed.l : undefined;
    return { end, index, bytes, ...(leaf !== undefined ? { leaf } : {}) };
  } catch {
    return null;
  }
}

export type JsonlWindow = {
  /** Parsed lines, oldest first (lines that do not parse are left out). */
  records: unknown[];
  /** Absolute byte offset of each line's start. */
  offsets: number[];
  /** Byte offset of the first whole line in the window. */
  start: number;
  /** Byte offset just past the last whole line in the window. */
  end: number;
  /**
   * The `end` the window was read up to. A cursor into this window re-reads
   * `[readEnd - maxBytes, readEnd)`, which yields the same leading lines even
   * after the file has grown.
   */
  readEnd: number;
  /** The window holds only part of a line longer than itself, so that line is skipped. */
  skippedLine?: true;
};

/** A compressed log longer than this once inflated is not read. */
const MAX_INFLATED_BYTES = 512 * 1024 * 1024;

export type ByteSource = {
  size: number;
  read: (start: number, length: number) => Promise<Buffer>;
  close: () => Promise<void>;
};

/**
 * Codex compresses its older rollouts (`.jsonl.zst`). A zstd frame has no way
 * in but its start, so such a file is inflated whole and offsets count its
 * inflated bytes.
 */
export async function openByteSource(filePath: string): Promise<ByteSource> {
  if (filePath.toLowerCase().endsWith(".zst")) {
    const inflated = await promisify(zlib.zstdDecompress)(await fs.promises.readFile(filePath), {
      maxOutputLength: MAX_INFLATED_BYTES,
    });
    // zstd ends a cut-off frame without an error and without output.
    if (!inflated.length) throw new Error("The compressed log is cut off or empty.");
    return {
      size: inflated.length,
      read: async (start, length) => inflated.subarray(start, start + length),
      close: async () => undefined,
    };
  }
  const handle = await fs.promises.open(filePath, "r");
  const size = await handle.stat().then((stat) => stat.size, async (error) => {
    await handle.close().catch(() => undefined);
    throw error;
  });
  return {
    size,
    read: async (start, length) => {
      const buffer = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled);
    },
    close: () => handle.close(),
  };
}

/**
 * The whole lines in `[end - maxBytes, end)` of a JSONL log (`end` defaults
 * to its size). A partial line at either edge is left out: the leading
 * one belongs to the previous window, a trailing one is still being written.
 * Async so a large read never blocks the Electron main thread.
 */
export async function readJsonlWindow(
  source: ByteSource,
  args: { end?: number | null; maxBytes: number },
): Promise<JsonlWindow | null> {
  try {
    const size = source.size;
    const end = Math.min(size, Math.max(0, args.end ?? size));
    const windowStart = Math.max(0, end - Math.max(1, Math.floor(args.maxBytes)));
    if (end - windowStart <= 0) return { records: [], offsets: [], start: 0, end: 0, readEnd: end };
    // Read one byte before the window: when it is a newline, the window's
    // first line is whole and is kept.
    const readStart = windowStart > 0 ? windowStart - 1 : 0;
    const length = end - readStart;
    const bytes = await source.read(readStart, length);
    let first = 0;
    if (readStart > 0 || windowStart > 0) {
      const newline = bytes.indexOf(0x0a);
      // No newline, or only the one that ends the window: the window is part of
      // one oversized line. Skip it whole so paging still moves backwards.
      if (newline < 0 || newline === bytes.length - 1) {
        return { records: [], offsets: [], start: windowStart, end: windowStart, readEnd: end, skippedLine: true };
      }
      first = newline + 1;
    }
    const lastNewline = bytes.lastIndexOf(0x0a);
    // At end of file, a last line without a trailing newline is complete when
    // it parses; any other trailing fragment is dropped.
    const tailEnd = lastNewline >= first ? lastNewline + 1 : first;
    const records: unknown[] = [];
    const offsets: number[] = [];
    let cursor = first;
    while (cursor < tailEnd) {
      let next = bytes.indexOf(0x0a, cursor);
      if (next < 0 || next >= tailEnd) next = tailEnd - 1;
      pushLine(bytes.subarray(cursor, next), readStart + cursor, records, offsets);
      cursor = next + 1;
    }
    let windowEnd = readStart + tailEnd;
    if (tailEnd < bytes.length && readStart + bytes.length === size) {
      const trailing = bytes.subarray(tailEnd);
      if (pushLine(trailing, readStart + tailEnd, records, offsets)) windowEnd = size;
    }
    return { records, offsets, start: readStart + first, end: windowEnd, readEnd: end };
  } catch {
    return null;
  }
}

const BACKWARD_SCAN_CHUNK_BYTES = 256 * 1024;
const BACKWARD_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const BACKWARD_SCAN_MAX_LINE_BYTES = 8 * 1024 * 1024;

/**
 * Hands the parsed lines that hold one of `markers` to `visit`, newest first,
 * until it returns true. For a setting a long log repeats: its newest value can
 * sit far before the end. `truncated` says that the size limit ended the scan.
 * Null when the log cannot be read.
 */
export async function scanJsonlBackward(
  filePath: string,
  args: { markers: readonly string[]; visit: (record: unknown) => boolean },
): Promise<{ truncated: boolean; bytesScanned: number; size: number } | null> {
  let source: ByteSource | null = null;
  try {
    source = await openByteSource(filePath);
    const { size } = source;
    let position = size;
    // The start of the line that the previous chunk cut.
    let cutLine: Buffer = Buffer.alloc(0);
    while (position > 0 && size - position < BACKWARD_SCAN_MAX_BYTES) {
      const start = Math.max(0, position - BACKWARD_SCAN_CHUNK_BYTES);
      const bytes = Buffer.concat([await source.read(start, position - start), cutLine]);
      position = start;
      const firstNewline = start > 0 ? bytes.indexOf(0x0a) : -1;
      if (start > 0 && firstNewline < 0) {
        cutLine = bytes.length <= BACKWARD_SCAN_MAX_LINE_BYTES ? bytes : Buffer.alloc(0);
        continue;
      }
      cutLine = Buffer.from(bytes.subarray(0, Math.max(0, firstNewline)));
      const lines = bytes.subarray(firstNewline + 1).toString("utf8").split("\n");
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]!;
        if (!args.markers.some((marker) => line.includes(marker))) continue;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (args.visit(record)) return { truncated: false, bytesScanned: size - position, size };
      }
    }
    return { truncated: position > 0, bytesScanned: size - position, size };
  } catch {
    return null;
  } finally {
    await source?.close().catch(() => undefined);
  }
}

/** Adds a line that parses; reports whether it did. */
function pushLine(line: Buffer, offset: number, records: unknown[], offsets: number[]): boolean {
  const text = line.toString("utf8").trim();
  if (!text) return false;
  try {
    records.push(JSON.parse(text));
    offsets.push(offset);
    return true;
  } catch {
    return false;
  }
}

export type PageCut = {
  page: AgentChatEventEnvelope[];
  /** Events of this source before the page (same window / same list). */
  earlier: AgentChatEventEnvelope[];
  olderCursor: string | null;
};

/**
 * Cuts the newest `maxEvents` events before `index` (all when null), and
 * names the cursor for the page before them. `windowStart`/`windowEnd`/
 * `windowBytes` describe a file window; they are `null` for an in-memory list.
 */
export function cutPage(
  events: AgentChatEventEnvelope[],
  args: {
    maxEvents: number;
    index: number | null;
    windowStart: number | null;
    windowEnd: number | null;
    windowBytes: number | null;
    /** The live record this window was read with, and the one the older window needs. */
    leaf?: string | null;
    olderLeaf?: string | null;
  },
): PageCut {
  const limit = args.index === null ? events.length : Math.min(args.index, events.length);
  const available = events.slice(0, limit);
  const pageStart = Math.max(0, available.length - args.maxEvents);
  let olderCursor: string | null = null;
  if (pageStart > 0) {
    olderCursor = encodeEventsCursor({ end: args.windowEnd, index: pageStart, bytes: args.windowBytes, leaf: args.leaf });
  } else if (args.windowStart !== null && args.windowStart > 0) {
    olderCursor = encodeEventsCursor({ end: args.windowStart, index: null, leaf: args.olderLeaf });
  }
  return {
    page: available.slice(pageStart),
    earlier: available.slice(0, pageStart),
    olderCursor,
  };
}

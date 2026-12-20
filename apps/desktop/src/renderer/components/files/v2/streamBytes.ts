import { base64ToBytes } from "../../../lib/base64";
import type { FilesReadFileRangeResult } from "../../../../shared/types";
import type { PinnedFilesApi } from "./pinnedFilesApi";

/** The file is larger than the caller would read; `totalSize` is its size. */
export class FileTooLargeToStreamError extends Error {
  constructor(readonly totalSize: number) {
    super(`File is too large to read (${totalSize} bytes).`);
    this.name = "FileTooLargeToStreamError";
  }
}

export type StreamFileBytesOptions = {
  chunkLength?: number;
  isCancelled?: () => boolean;
  /** Refuse a file larger than this, from the first range's `totalSize` when it names one. */
  maxBytes?: number;
  /** Refuse from the first range's `totalSize`, before the rest is read. */
  refuseOverBytes?: number;
  /** Bytes received so far, and the file's size once the first range names it. */
  onProgress?: (loaded: number, total: number | null) => void;
};

export type StreamFileRangesOptions = {
  chunkLength?: number;
  isCancelled?: () => boolean;
  /** Byte offset to start at (default 0). */
  startOffset?: number;
  /** Stop before this byte offset; the result says `truncated` when the file goes on. */
  endOffset?: number;
  /** Each range's exact bytes, in file order. */
  onChunk: (bytes: Uint8Array<ArrayBuffer>) => void;
  /** Called with the file's size once the first range names it, before any `onChunk`. */
  onTotalSize?: (totalSize: number | null) => void;
};

/**
 * How many ranges are requested at once. On another computer every range is a
 * round trip, so a 25 MB recording read one 512 KB range at a time waits on
 * ~50 trips back to back; a few in flight hide most of that latency without
 * holding much more than a couple of megabytes in transit.
 */
const RANGE_READS_IN_FLIGHT = 4;

function tooLargeError(maxBytes: number): Error {
  return new Error(`File is too large to stream into memory (${maxBytes} byte limit).`);
}

function pageBytes(page: FilesReadFileRangeResult): Uint8Array<ArrayBuffer> {
  return page.encoding === "base64" ? base64ToBytes(page.content) : new TextEncoder().encode(page.content);
}

/**
 * Read a file's bytes via readFileRange from `startOffset` up to `endOffset`
 * (or the end), handing each range's bytes to `onChunk` in file order.
 *
 * Each range asks for raw bytes, so every slice is the file's exact bytes:
 * without `raw`, the host re-sniffs each range on its own and may hand back a
 * text decoding of a binary slice (a GLB whose JSON part spans a range
 * boundary), which no re-encoding can restore. A text reader decodes the
 * slices with one streaming `TextDecoder`, so a character split across two
 * ranges still decodes.
 *
 * When the first range is exact and names the file's size, later ranges are
 * requested several at a time and checked in order; a host that answers with
 * anything else (a lane-share guest's host strips `raw`) is read one range at
 * a time from the first range that did not line up.
 *
 * Returns whether the file went on past `endOffset`. Throws when a range
 * does not move forward (which would otherwise loop forever).
 */
export async function streamFileRanges(
  files: PinnedFilesApi,
  workspaceId: string,
  path: string,
  opts: StreamFileRangesOptions,
): Promise<{ truncated: boolean; cancelled: boolean }> {
  const chunkLength = opts.chunkLength ?? 512 * 1024;
  const endOffset = opts.endOffset ?? Number.POSITIVE_INFINITY;
  const lengthAt = (offset: number) => Math.max(1, Math.min(chunkLength, endOffset - offset));
  const read = (offset: number) => {
    const pending = files.readFileRange({ workspaceId, path, offset, length: lengthAt(offset), raw: true });
    // A read abandoned below (cancel, a range that did not line up, an earlier
    // failure) must not surface as an unhandled rejection; the awaited copy
    // still throws to this function.
    pending.catch(() => {});
    return pending;
  };
  const accept = (page: FilesReadFileRangeResult) => {
    if (page.content) opts.onChunk(pageBytes(page));
  };
  const cancelled = { truncated: false, cancelled: true };

  let next: number | null = opts.startOffset ?? 0;
  if (next >= endOffset) return { truncated: true, cancelled: false };
  const first = await read(next);
  if (opts.isCancelled?.()) return cancelled;
  const totalSize = typeof first.totalSize === "number" && Number.isFinite(first.totalSize) ? first.totalSize : null;
  opts.onTotalSize?.(totalSize);
  const limit = Math.min(totalSize ?? Number.POSITIVE_INFINITY, endOffset);
  accept(first);
  const firstOffset = next;
  next = first.nextOffset;

  const linesUp = (page: FilesReadFileRangeResult, offset: number) =>
    totalSize != null
    && page.encoding === "base64"
    && page.totalSize === totalSize
    && page.rangeStart === offset
    && page.rangeEnd === Math.min(offset + lengthAt(offset), totalSize);

  if (next != null && next < limit && totalSize != null && linesUp(first, firstOffset)) {
    const inFlight: { offset: number; page: Promise<FilesReadFileRangeResult> }[] = [];
    let scheduleAt = next;
    const fill = () => {
      while (inFlight.length < RANGE_READS_IN_FLIGHT && scheduleAt < limit) {
        inFlight.push({ offset: scheduleAt, page: read(scheduleAt) });
        scheduleAt += lengthAt(scheduleAt);
      }
    };
    fill();
    while (inFlight.length > 0) {
      const { offset, page: pending } = inFlight.shift()!;
      const page = await pending;
      if (opts.isCancelled?.()) return cancelled;
      if (!linesUp(page, offset)) {
        // One range at a time from here; the reads still in flight are dropped.
        next = offset;
        inFlight.length = 0;
        break;
      }
      accept(page);
      next = page.nextOffset;
      fill();
    }
  }

  while (next != null && next < endOffset) {
    const offset: number = next;
    const page = await read(offset);
    if (opts.isCancelled?.()) return cancelled;
    accept(page);
    if (page.nextOffset != null && page.nextOffset <= offset) {
      throw new Error("The file could not be read to the end.");
    }
    next = page.nextOffset;
  }
  return { truncated: next != null, cancelled: false };
}

/**
 * A whole file's bytes, as the ordered slices they arrived in (a caller
 * building a Blob can hand them over without another copy). Slices are never
 * joined base64-first: a non-final range whose length isn't a multiple of 3
 * is `=`-padded, and that padding would land mid-string.
 */
export async function streamFileChunks(
  files: PinnedFilesApi,
  workspaceId: string,
  path: string,
  opts: StreamFileBytesOptions = {},
): Promise<{ parts: Uint8Array<ArrayBuffer>[]; total: number }> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  let knownTotal: number | null = null;
  const result = await streamFileRanges(files, workspaceId, path, {
    chunkLength: opts.chunkLength,
    isCancelled: opts.isCancelled,
    onTotalSize: (size) => {
      knownTotal = size;
      if (size == null) return;
      if (opts.refuseOverBytes != null && size > opts.refuseOverBytes) throw new FileTooLargeToStreamError(size);
      // Fail before transferring the rest rather than after.
      if (opts.maxBytes != null && size > opts.maxBytes) throw tooLargeError(opts.maxBytes);
    },
    onChunk: (bytes) => {
      if (opts.maxBytes != null && total + bytes.length > opts.maxBytes) throw tooLargeError(opts.maxBytes);
      parts.push(bytes);
      total += bytes.length;
      opts.onProgress?.(total, knownTotal);
    },
  });
  if (result.cancelled) return { parts: [], total: 0 };
  return { parts, total };
}

/** `streamFileChunks`, joined into one byte array. */
export async function streamFileBytes(
  files: PinnedFilesApi,
  workspaceId: string,
  path: string,
  opts: StreamFileBytesOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const { parts, total } = await streamFileChunks(files, workspaceId, path, opts);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

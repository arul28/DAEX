import fs from "node:fs";
import path from "node:path";
import type {
  AgentChatEventEnvelope,
  AgentChatEventHistoryPage,
} from "../../../../desktop/src/shared/types";
import { isParentVisibleTranscriptEnvelope, parseAgentChatTranscriptAsync } from "../../../../desktop/src/shared/chatTranscript";
import {
  readHistoryFileRange,
  readHistoryFileSize,
  resolveReadableHistoryPath,
} from "../../../../desktop/src/main/services/storage/historyCompression";
import {
  readParentTranscriptPage,
  readTranscriptHistoryPageBeforeSequence,
  scanTranscriptPendingInputEnvelopesBeforeOffset,
} from "../../../../desktop/src/main/services/chat/chatTranscriptHistoryPager";
import { resolvePreWindowUnresolvedApprovals } from "../../../../desktop/src/shared/chatPendingInputRetention";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { runWithAbortSignal } from "./abortSignal";
import { readTurnAlignedTranscriptTail } from "./chatLogResume";

/**
 * Transcript reads shared by every sync ingress that serves a chat straight
 * from its JSONL file: the project sync host (personal and cross-project
 * subscriptions) and the brain fallback handler (which has no project runtime
 * at all). One implementation, so a roster socket parked on the fallback gets
 * byte-for-byte the pages and live rows a project host would send.
 */

export const SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES = 128 * 1024;
export const SYNC_HOST_CHAT_TRANSCRIPT_MAX_RECORD_BYTES = 2 * 1024 * 1024;

/**
 * The storage identity of a transcript, independent of whether it is currently
 * compressed. The history compressor swaps `<id>.jsonl` for `<id>.jsonl.gz`
 * (and a new turn reinflates it), so a path captured at subscribe time and one
 * resolved later can differ only by that suffix and still name the same log.
 */
export function transcriptStorageKey(transcriptPath: string): string {
  const resolved = path.resolve(transcriptPath);
  return resolved.endsWith(".gz") ? resolved.slice(0, -3) : resolved;
}

/**
 * The file to read right now for a transcript captured earlier: the plain
 * append target when it exists, else its gzip replacement, else the captured
 * path unchanged (a session registered before its first write).
 */
export function currentReadableTranscriptPath(transcriptPath: string): string {
  return resolveReadableHistoryPath(transcriptPath) ?? transcriptPath;
}

/** Logical (decompressed) size of a transcript, trying its gzip sibling too. */
export async function readTranscriptLogicalSize(transcriptPath: string | null): Promise<number> {
  if (!transcriptPath) return 0;
  const candidates = transcriptPath.endsWith(".gz")
    ? [transcriptPath]
    : [transcriptPath, `${transcriptPath}.gz`];
  for (const candidate of candidates) {
    try {
      return await readHistoryFileSize(candidate);
    } catch {
      // A session row normally points at the plain append target even after
      // storage compression. Try its transparent gzip sibling next.
    }
  }
  return 0;
}

/**
 * Reads a byte-capped TAIL snapshot of a chat transcript straight off disk —
 * the file-backed analogue of agentChatService.getChatEventHistory, used when
 * the session lives in a project this ingress has no runtime for. A leading
 * partial line at the cut point is dropped.
 */
export async function readTranscriptTailSnapshot(
  transcriptPath: string,
  maxBytes: number,
  signal?: AbortSignal,
  knownSize?: number,
  sessionIdFilter?: string,
): Promise<{
  events: AgentChatEventEnvelope[];
  transcriptSize: number;
  truncated: boolean;
  tailStartOffset: number;
}> {
  try {
    const size = typeof knownSize === "number" && Number.isFinite(knownSize) && knownSize > 0
      ? knownSize
      : await readHistoryFileSize(transcriptPath);
    const start = Math.max(0, size - Math.max(1_024, maxBytes));
    if (size <= start) {
      return { events: [], transcriptSize: size, truncated: false, tailStartOffset: 0 };
    }
    const out = await readHistoryFileRange(
      transcriptPath,
      start,
      size - start,
      signal,
    );
    // Drop a leading partial line when starting mid-file so the parser never
    // sees a truncated JSON object as the first record. The first complete
    // line's logical offset becomes the paging seam; a page ending there can
    // recover the dropped straddling record without a gap.
    let sliceStart = 0;
    if (start > 0) {
      const firstNewline = out.indexOf(0x0a);
      sliceStart = firstNewline >= 0 ? firstNewline + 1 : out.length;
    }
    const raw = out.subarray(sliceStart).toString("utf8");
    const tailStartOffset = start + sliceStart;
    return {
      events: (await parseAgentChatTranscriptAsync(raw, { signal, sessionIdFilter })).filter(isParentVisibleTranscriptEnvelope),
      transcriptSize: size,
      truncated: tailStartOffset > 0,
      tailStartOffset,
    };
  } catch (error) {
    signal?.throwIfAborted();
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      // The resolver already authorized and sandboxed this path. A session
      // may be registered just before its transcript is created (or rotate
      // between stat/read), so keep the subscription live and let the pump
      // discover the file when it appears.
      return { events: [], transcriptSize: 0, truncated: false, tailStartOffset: 0 };
    }
    throw error;
  }
}

/** A `chat_subscribe` snapshot's tail budget when the client names none. */
export const SYNC_CHAT_SNAPSHOT_DEFAULT_BYTES = 220_000;
const SYNC_CHAT_SNAPSHOT_MIN_BYTES = 1_024;
const SYNC_CHAT_SNAPSHOT_MAX_BYTES = 2_000_000;

/** The client's requested snapshot budget, bounded; the default when it sent none. */
export function clampChatSnapshotMaxBytes(requested: unknown): number {
  const bytes = typeof requested === "number" && Number.isFinite(requested)
    ? requested
    : SYNC_CHAT_SNAPSHOT_DEFAULT_BYTES;
  return Math.max(SYNC_CHAT_SNAPSHOT_MIN_BYTES, Math.min(SYNC_CHAT_SNAPSHOT_MAX_BYTES, Math.floor(bytes)));
}

export type FileBackedChatSnapshot = {
  events: AgentChatEventEnvelope[];
  /** Unresolved approval requests from before the window (chatLogV2 only). */
  pinnedEvents: AgentChatEventEnvelope[];
  truncated: boolean;
  transcriptSize: number;
  tailStartOffset: number;
  hasOlderHistory: boolean;
};

/**
 * The `chat_subscribe` snapshot of a chat served from its transcript file (a
 * personal chat, or a project chat this ingress has no runtime for). chatLogV2
 * clients get the tail cut at a turn boundary with pending approvals pinned;
 * if that read fails, everyone gets the plain byte tail.
 */
export async function readFileBackedChatSnapshot(args: {
  transcriptPath: string;
  sessionId: string;
  maxBytes: number;
  chatLogV2: boolean;
  /** Leave out open cards from before the bytes this read covers (`peerKeepsPinnedEventsApart`). */
  omitOlderPinnedEvents?: boolean;
  knownSize?: number;
  signal?: AbortSignal;
  logger: Pick<Logger, "warn">;
  /** `sync_host` or `sync_brain`: which ingress logged a failed aligned read. */
  logPrefix: string;
}): Promise<FileBackedChatSnapshot> {
  const { transcriptPath, sessionId, maxBytes, signal, knownSize } = args;
  if (args.chatLogV2) {
    try {
      const aligned = await runWithAbortSignal(
        () => readTurnAlignedTranscriptTail({
          transcriptPath,
          sessionId,
          maxBytes,
          omitOlderPinnedEvents: args.omitOlderPinnedEvents === true,
          ...(signal ? { signal } : {}),
        }),
        signal,
        "Sync operation aborted.",
      );
      return {
        ...aligned,
        events: aligned.events.filter(isParentVisibleTranscriptEnvelope),
        pinnedEvents: aligned.pinnedEvents.filter(isParentVisibleTranscriptEnvelope),
        hasOlderHistory: aligned.tailStartOffset > 0,
      };
    } catch (error) {
      signal?.throwIfAborted();
      // Fall back to the plain tail below.
      args.logger.warn(`${args.logPrefix}.chat_aligned_tail_failed`, {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const tail = await runWithAbortSignal(
    () => readTranscriptTailSnapshot(transcriptPath, maxBytes, signal, knownSize, sessionId),
    signal,
    "Sync operation aborted.",
  );
  const retainPreTailForPlainSnapshot = async (
    snapshot: { events: AgentChatEventEnvelope[]; tailStartOffset: number; transcriptSize: number; truncated: boolean },
    hasOlderHistory: boolean,
  ): Promise<FileBackedChatSnapshot> => {
    if (snapshot.tailStartOffset <= 0 || (args.chatLogV2 && args.omitOlderPinnedEvents)) {
      return { ...snapshot, pinnedEvents: [], hasOlderHistory };
    }
    const preTail = await runWithAbortSignal(
      () => scanTranscriptPendingInputEnvelopesBeforeOffset({
        transcriptPath,
        sessionId,
        beforeOffset: snapshot.tailStartOffset,
        ...(signal ? { signal } : {}),
      }),
      signal,
      "Sync operation aborted.",
    ).then(
      (result) => result.envelopes,
      (error) => {
        if (signal?.aborted) throw error;
        args.logger.warn(`${args.logPrefix}.chat_pre_tail_pending_input_scan_failed`, {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      },
    );
    const surviving = resolvePreWindowUnresolvedApprovals(preTail, snapshot.events)
      .filter(isParentVisibleTranscriptEnvelope);
    return args.chatLogV2
      ? {
          ...snapshot,
          events: snapshot.events,
          pinnedEvents: surviving,
          hasOlderHistory,
        }
      : {
          ...snapshot,
          events: surviving.length > 0 ? [...surviving, ...snapshot.events] : snapshot.events,
          pinnedEvents: [],
          hasOlderHistory,
        };
  };
  if (tail.events.length === 0 && tail.tailStartOffset > 0) {
    // The byte tail held no complete parent row. Page past any private
    // output to the newest visible row, even if it exceeds the budget.
    const page = await readParentTranscriptPage({
      transcriptPath,
      sessionId,
      beforeOffset: tail.transcriptSize,
      maxBytes,
      ...(signal ? { signal } : {}),
    });
    return await retainPreTailForPlainSnapshot(
      {
        events: page.envelopes,
        transcriptSize: tail.transcriptSize,
        truncated: page.hasMore,
        tailStartOffset: page.startOffset,
      },
      page.hasMore,
    );
  }
  return await retainPreTailForPlainSnapshot(tail, tail.tailStartOffset > 0);
}

/**
 * One older page of a subscribed transcript, by durable sequence
 * (`beforeSequence`, chatLogV2) or by byte cursor (`beforeOffset`). Reads
 * whichever file currently holds the log, so a transcript that was compressed
 * or reinflated since the subscribe still pages.
 */
export async function readSubscribedTranscriptHistoryPage(args: {
  transcriptPath: string;
  sessionId: string;
  beforeOffset: number;
  beforeSequence: number | null;
  maxBytes?: number | null;
  signal?: AbortSignal;
}): Promise<AgentChatEventHistoryPage> {
  const transcriptPath = currentReadableTranscriptPath(args.transcriptPath);
  const read = args.beforeSequence != null
    ? await readTranscriptHistoryPageBeforeSequence({
      transcriptPath,
      sessionId: args.sessionId,
      beforeSequence: args.beforeSequence,
      isVisible: isParentVisibleTranscriptEnvelope,
      maxBytes: args.maxBytes,
      ...(args.signal ? { signal: args.signal } : {}),
    })
    : await readParentTranscriptPage({
      transcriptPath,
      sessionId: args.sessionId,
      beforeOffset: args.beforeOffset,
      maxBytes: args.maxBytes,
      ...(args.signal ? { signal: args.signal } : {}),
    });
  return {
    sessionId: args.sessionId,
    events: read.envelopes.filter(isParentVisibleTranscriptEnvelope),
    startOffset: read.startOffset,
    // Per-row locations, so a later `chat_tool_result` for a row on this page
    // can be answered by an exact read instead of a scan that may not reach
    // back this far.
    envelopeStartOffsets: read.envelopeStartOffsets.filter((_, index) => isParentVisibleTranscriptEnvelope(read.envelopes[index]!)),
    hasMore: read.hasMore,
    sessionFound: true,
  };
}

/** How far back a tail that lost its place looks for the newest row it sent. */
const REWRITTEN_TAIL_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The rows after the newest one that was sent. The last rows of the file when
 * no row is known as sent (another host sent them): the client has or lacks
 * them, and drops those it has.
 */
async function rowsNotSentYet(
  fh: fs.promises.FileHandle,
  size: number,
  wasSent: (event: AgentChatEventEnvelope) => boolean,
): Promise<{ events: AgentChatEventEnvelope[]; nextOffset: number }> {
  let lastRows: { events: AgentChatEventEnvelope[]; nextOffset: number } | null = null;
  for (let window = SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES; ; window *= 4) {
    const start = Math.max(0, size - window);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buffer, 0, buffer.length, start);
    const slice = buffer.subarray(0, bytesRead);
    const first = start > 0 ? slice.indexOf(0x0a) + 1 : 0;
    const end = slice.lastIndexOf(0x0a) + 1;
    const events = end > first
      ? (await parseAgentChatTranscriptAsync(slice.toString("utf8", first, end))).filter(isParentVisibleTranscriptEnvelope)
      : [];
    let newestSent = events.length - 1;
    while (newestSent >= 0 && !wasSent(events[newestSent]!)) newestSent -= 1;
    if (newestSent >= 0) return { events: events.slice(newestSent + 1), nextOffset: start + end };
    lastRows ??= { events, nextOffset: end > 0 ? start + end : size };
    if (start === 0 || window >= REWRITTEN_TAIL_MAX_BYTES) return lastRows;
  }
}

/**
 * Bounded incremental read of complete JSONL rows appended since
 * `startOffset` — the live-tail half of a file-backed chat subscription.
 * `scanOffset` carries a bounded scan for the newline of one oversized row.
 */
export async function readChatTranscriptEventsSince(
  transcriptPath: string,
  startOffset: number,
  scanOffset: number | null,
  wasSent?: (event: AgentChatEventEnvelope) => boolean,
): Promise<{
  events: AgentChatEventEnvelope[];
  nextOffset: number;
  nextScanOffset: number | null;
  droppedOversizedRecordBytes: number | null;
  reachedEof: boolean;
  readFailed?: boolean;
}> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(transcriptPath, "r");
    const stat = await fh.stat();
    const size = stat.size;
    const durableStart = Math.max(0, Math.floor(startOffset));
    // A truncation/rotation invalidates both cursors. Restart from the new
    // EOF, with the rows before it that were not sent yet.
    if (size < durableStart || (scanOffset != null && size < scanOffset)) {
      return {
        ...(wasSent ? await rowsNotSentYet(fh, size, wasSent) : { events: [], nextOffset: size }),
        nextScanOffset: null,
        droppedOversizedRecordBytes: null,
        reachedEof: true,
      };
    }
    const normalizedScanOffset = scanOffset == null
      ? null
      : Math.max(durableStart, Math.floor(scanOffset));
    const readStart = normalizedScanOffset ?? durableStart;
    if (size <= readStart) {
      return {
        events: [],
        nextOffset: durableStart,
        nextScanOffset: normalizedScanOffset,
        droppedOversizedRecordBytes: null,
        reachedEof: normalizedScanOffset == null,
      };
    }

    if (wasSent && durableStart > 0) {
      // A position is always the start of a row. In a file that was rewritten
      // and is still longer than it, it almost never is.
      const before = Buffer.alloc(1);
      await fh.read(before, 0, 1, durableStart - 1);
      if (before[0] !== 0x0a) {
        return {
          ...await rowsNotSentYet(fh, size, wasSent),
          nextScanOffset: null,
          droppedOversizedRecordBytes: null,
          reachedEof: true,
        };
      }
    }

    const readLength = Math.min(
      size - readStart,
      SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES,
    );
    const out = Buffer.alloc(readLength);
    const { bytesRead } = await fh.read(out, 0, out.length, readStart);
    const readSlice = out.subarray(0, bytesRead);
    if (normalizedScanOffset != null) {
      const firstNewline = readSlice.indexOf(0x0a);
      if (firstNewline < 0) {
        return {
          events: [],
          nextOffset: durableStart,
          nextScanOffset: readStart + bytesRead,
          droppedOversizedRecordBytes: null,
          reachedEof: false,
        };
      }
      const firstRecordEnd = readStart + firstNewline + 1;
      const firstRecordBytes = firstRecordEnd - durableStart;
      const lastNewline = readSlice.lastIndexOf(0x0a);
      if (firstRecordBytes <= SYNC_HOST_CHAT_TRANSCRIPT_MAX_RECORD_BYTES) {
        // The long record is still deliverable. Re-read it once, now that a
        // complete boundary is known, together with any later complete rows
        // already present in this bounded scan chunk.
        const completeEnd = readStart + lastNewline + 1;
        const completeBytes = completeEnd - durableStart;
        const completeSlice = Buffer.alloc(completeBytes);
        let rereadBytes = 0;
        while (rereadBytes < completeBytes) {
          const reread = await fh.read(
            completeSlice,
            rereadBytes,
            completeBytes - rereadBytes,
            durableStart + rereadBytes,
          );
          if (reread.bytesRead <= 0) break;
          rereadBytes += reread.bytesRead;
        }
        if (rereadBytes < completeBytes) {
          return {
            events: [],
            nextOffset: durableStart,
            nextScanOffset: normalizedScanOffset,
            droppedOversizedRecordBytes: null,
            reachedEof: false,
          };
        }
        const nextOffset = durableStart + completeSlice.length;
        return {
          events: (await parseAgentChatTranscriptAsync(completeSlice.toString("utf8"))).filter(isParentVisibleTranscriptEnvelope),
          nextOffset,
          nextScanOffset: null,
          droppedOversizedRecordBytes: null,
          reachedEof: nextOffset === size,
        };
      }

      // A single record beyond the explicit one-record ceiling is not safe
      // to materialize. Drop exactly that complete row, surface a structured
      // warning, and recover at its newline; later complete rows still flow.
      const firstCompleteOffset = firstNewline + 1;
      const completeSlice = readSlice.subarray(firstCompleteOffset, lastNewline + 1);
      const nextOffset = readStart + lastNewline + 1;
      return {
        events: completeSlice.length > 0
          ? (await parseAgentChatTranscriptAsync(completeSlice.toString("utf8"))).filter(isParentVisibleTranscriptEnvelope)
          : [],
        nextOffset,
        nextScanOffset: null,
        droppedOversizedRecordBytes: firstRecordBytes,
        reachedEof: nextOffset === size,
      };
    }

    const lastNewline = readSlice.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      const hitReadBound = bytesRead === SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES;
      return {
        events: [],
        nextOffset: durableStart,
        // A short trailing record may still be mid-write, so retain and
        // retry it. Once one record fills the normal cap, scan for its
        // newline in bounded chunks; a record within the separate hard
        // ceiling is then re-read and delivered intact.
        nextScanOffset: hitReadBound ? readStart + bytesRead : null,
        droppedOversizedRecordBytes: null,
        reachedEof: false,
      };
    }

    const completeSlice = readSlice.subarray(0, lastNewline + 1);
    const raw = completeSlice.toString("utf8");
    const nextOffset = durableStart + completeSlice.length;
    return {
      events: (await parseAgentChatTranscriptAsync(raw)).filter(isParentVisibleTranscriptEnvelope),
      nextOffset,
      nextScanOffset: null,
      droppedOversizedRecordBytes: null,
      reachedEof: nextOffset === size,
    };
  } catch {
    return {
      events: [],
      nextOffset: Math.max(0, startOffset),
      nextScanOffset: scanOffset,
      droppedOversizedRecordBytes: null,
      reachedEof: false,
      readFailed: true,
    };
  } finally {
    await fh?.close().catch(() => {});
  }
}

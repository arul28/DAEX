import { isParentVisibleTranscriptEnvelope } from "../../../../desktop/src/shared/chatTranscript";
import type { AgentChatEventEnvelope } from "../../../../desktop/src/shared/types";
import {
  isOmittedHistoryRowNotice,
  readParentTranscriptPage,
  readTranscriptHistoryPage,
  scanTranscriptPendingInputEnvelopesBeforeOffset,
  SEQUENCE_PROBE_MAX_ROW_BYTES,
} from "../../../../desktop/src/main/services/chat/chatTranscriptHistoryPager";
import { readHistoryFileSize, resolveReadableHistoryPath } from "../../../../desktop/src/main/services/storage/historyCompression";
import { turnAlignedSnapshotStart } from "../../../../desktop/src/shared/chatSnapshotBoundary";
import {
  resolvePreWindowUnresolvedApprovals,
  unresolvedApprovalRequestEnvelopes,
} from "../../../../desktop/src/shared/chatPendingInputRetention";

/**
 * Durable chat log reads for the `chatLogV2` sync protocol.
 *
 * Both readers work on the one transcript file a chat's history readers share
 * (see `agentChatService.resolveChatTranscriptPath`), walking it backwards in
 * bounded pages through the same pager `chat_history` uses, so byte cursors and
 * row boundaries agree with every other reader.
 */

/** Largest persisted byte span a `sinceSequence` resume replays. */
export const CHAT_SEQUENCE_RESUME_MAX_BYTES = 2_000_000;
const RESUME_PAGE_BYTES = 512 * 1024;

export type ChatSequenceResumeGapReason =
  | "unknown_sequence"
  | "ahead_of_log"
  | "resume_too_large"
  | "non_monotonic"
  /**
   * A row after the client's sequence is too large to page. Its stand-in has
   * no sequence (it is display-only), so a resume would leave a silent hole
   * in the client's log; the client takes a snapshot instead.
   */
  | "row_too_large";

export type ChatSequenceResumeRead =
  | {
      status: "ok";
      /** Persisted events with `sequence > sinceSequence`, oldest first. */
      events: AgentChatEventEnvelope[];
      /** Highest persisted sequence seen (0 when the log is empty). */
      maxSequence: number;
    }
  | { status: "gap"; reason: ChatSequenceResumeGapReason };

function envelopeSequence(envelope: AgentChatEventEnvelope): number | null {
  const value = envelope.sequence;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** The caller names the plain file; an old chat's log is kept as `.gz` beside it. */
function storedTranscriptPath(transcriptPath: string): string {
  return resolveReadableHistoryPath(transcriptPath) ?? transcriptPath;
}

async function readLogicalSizeOrZero(transcriptPath: string): Promise<number> {
  try {
    return await readHistoryFileSize(transcriptPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    throw error;
  }
}

/**
 * Every persisted event after `sinceSequence`, or a gap.
 *
 * Walks back from EOF until it reaches a row whose sequence is at or below
 * `sinceSequence` (the client's last row) — proof that nothing between the
 * client's log and the returned events is missing. Answers `gap` when that
 * proof is not available within `maxBytes`, when the client claims a sequence
 * newer than anything persisted, or when the scanned rows are not strictly
 * increasing (legacy transcripts restarted numbering across host restarts, and
 * a resume across such a seam would be ambiguous). Unsequenced rows are live-
 * only by contract and never replayed.
 */
export async function readChatEventsAfterSequence(args: {
  transcriptPath: string;
  sessionId: string;
  sinceSequence: number;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<ChatSequenceResumeRead> {
  const sinceSequence = Math.max(0, Math.floor(args.sinceSequence));
  const maxBytes = Math.max(64 * 1024, Math.floor(args.maxBytes ?? CHAT_SEQUENCE_RESUME_MAX_BYTES));
  const transcriptPath = storedTranscriptPath(args.transcriptPath);
  const size = await readLogicalSizeOrZero(transcriptPath);
  if (size <= 0) {
    return sinceSequence === 0
      ? { status: "ok", events: [], maxSequence: 0 }
      : { status: "gap", reason: "unknown_sequence" };
  }

  // Newest first while walking back; reversed once at the end.
  const collectedNewestFirst: AgentChatEventEnvelope[] = [];
  let maxSequence = 0;
  let olderSequence = Number.POSITIVE_INFINITY;
  let beforeOffset = size;
  let bytesScanned = 0;
  let anchored = false;
  /**
   * An omitted-row stand-in was crossed before the anchor. Its row's sequence
   * is unknown (the stand-in is display-only), so the reply is complete only
   * if the sequences read prove it: see the check after the loop.
   */
  let crossedOmittedRow = false;
  /** That stand-in was newer than every sequenced row: the newest is unknown. */
  let newestRowOmitted = false;
  /** Sequenced rows read with `sequence > sinceSequence` (delivered or not). */
  let sequencesAfterSince = 0;
  /** The first omitted-row page is free of the byte budget. */
  let omittedRowSeen = false;

  while (!anchored) {
    args.signal?.throwIfAborted();
    const remaining = maxBytes - bytesScanned;
    if (remaining <= 0) return { status: "gap", reason: "resume_too_large" };
    const page = await readTranscriptHistoryPage({
      transcriptPath,
      sessionId: args.sessionId,
      beforeOffset,
      maxBytes: Math.min(RESUME_PAGE_BYTES, remaining),
      ...(args.signal ? { signal: args.signal } : {}),
    });
    // An omitted-row page is exactly that one row, none of it delivered. The
    // first one is free, so a client whose last row sits just below one big
    // row still resumes (proving that needs the row past it); each later one
    // counts up to the 8 MB parse bound, so a run of them stays in budget.
    const pageBytes = beforeOffset - page.startOffset;
    if (!page.envelopes.some(isOmittedHistoryRowNotice)) {
      bytesScanned += pageBytes;
    } else if (omittedRowSeen) {
      // At most the pager's parse bound.
      bytesScanned += Math.min(pageBytes, SEQUENCE_PROBE_MAX_ROW_BYTES);
    } else {
      omittedRowSeen = true;
    }
    for (let index = page.envelopes.length - 1; index >= 0; index -= 1) {
      const envelope = page.envelopes[index]!;
      if (isOmittedHistoryRowNotice(envelope)) {
        crossedOmittedRow = true;
        if (maxSequence === 0) newestRowOmitted = true;
        continue;
      }
      const sequence = envelopeSequence(envelope);
      if (sequence == null) continue;
      if (sequence >= olderSequence) return { status: "gap", reason: "non_monotonic" };
      olderSequence = sequence;
      if (maxSequence === 0) maxSequence = sequence;
      if (sequence <= sinceSequence) {
        anchored = true;
        break;
      }
      sequencesAfterSince += 1;
      if (isParentVisibleTranscriptEnvelope(envelope)) collectedNewestFirst.push(envelope);
    }
    if (anchored) break;
    if (page.startOffset <= 0 || !page.hasMore) {
      // Head of the log. A fresh client (0) takes everything; otherwise the log
      // must continue exactly where the client's stopped.
      const earliest = Number.isFinite(olderSequence) ? olderSequence : null;
      if (sinceSequence === 0 || earliest === sinceSequence + 1) {
        anchored = true;
        break;
      }
      return { status: "gap", reason: "unknown_sequence" };
    }
    if (bytesScanned >= maxBytes) return { status: "gap", reason: "resume_too_large" };
    beforeOffset = page.startOffset;
  }

  // Across an omitted row, answer "ok" only when every sequence in
  // (since, newest] was read: the newest is known (not itself omitted) and the
  // distinct, strictly decreasing sequences read above the anchor fill the
  // range exactly. Then the omitted row's sequence lies at or below `since`,
  // which the client already holds. Anything else (including a legacy log
  // with holes in its numbering) cannot be proven complete: gap, so the client
  // takes a snapshot instead of keeping a silent hole.
  if (
    crossedOmittedRow
    && (newestRowOmitted || sequencesAfterSince !== maxSequence - sinceSequence)
  ) {
    return { status: "gap", reason: "row_too_large" };
  }
  if (sinceSequence > maxSequence) return { status: "gap", reason: "ahead_of_log" };
  return { status: "ok", events: collectedNewestFirst.reverse(), maxSequence };
}

export type TurnAlignedTranscriptTail = {
  events: AgentChatEventEnvelope[];
  /** Unresolved approval requests read from before the window. */
  pinnedEvents: AgentChatEventEnvelope[];
  transcriptSize: number;
  tailStartOffset: number;
  truncated: boolean;
};

/**
 * File-backed `chatLogV2` snapshot for scopes without a live chat service
 * (personal chats and cross-project quick looks): the newest `maxBytes` of the
 * transcript with the cut moved back to the nearest turn boundary, reading at
 * most one extra budget to find it.
 */
export async function readTurnAlignedTranscriptTail(args: {
  transcriptPath: string;
  sessionId: string;
  maxBytes: number;
  /**
   * Pin nothing (`peerKeepsPinnedEventsApart`): an open card in the bytes read
   * here moves the window's start back to it, so no row between is missing.
   */
  omitOlderPinnedEvents?: boolean;
  signal?: AbortSignal;
}): Promise<TurnAlignedTranscriptTail> {
  const maxBytes = Math.max(1_024, Math.floor(args.maxBytes));
  const transcriptPath = storedTranscriptPath(args.transcriptPath);
  const size = await readLogicalSizeOrZero(transcriptPath);
  if (size <= 0) {
    return { events: [], pinnedEvents: [], transcriptSize: 0, tailStartOffset: 0, truncated: false };
  }
  const readBudget = maxBytes * 2;
  const events: AgentChatEventEnvelope[] = [];
  const offsets: number[] = [];
  let beforeOffset = size;
  while (beforeOffset > 0 && size - beforeOffset < readBudget) {
    args.signal?.throwIfAborted();
    const page = await readParentTranscriptPage({
      transcriptPath,
      sessionId: args.sessionId,
      beforeOffset,
      maxBytes: Math.min(2_000_000, readBudget - (size - beforeOffset)),
      ...(args.signal ? { signal: args.signal } : {}),
    });
    const pageOffsets = page.envelopeStartOffsets.length === page.envelopes.length
      ? page.envelopeStartOffsets
      : page.envelopes.map(() => page.startOffset);
    events.unshift(...page.envelopes);
    offsets.unshift(...pageOffsets);
    if (page.startOffset >= beforeOffset) break;
    beforeOffset = page.startOffset;
  }
  const cutFloor = size - maxBytes;
  let naturalStart = events.length;
  while (naturalStart > 0 && offsets[naturalStart - 1]! >= cutFloor) naturalStart -= 1;
  // A newest row larger than the budget starts before the cut. Keep it: an
  // empty window blanks a chat that has history.
  if (naturalStart === events.length && naturalStart > 0) naturalStart -= 1;
  const alignedStart = turnAlignedSnapshotStart(
    events,
    naturalStart,
    maxBytes,
    (index) => (offsets[index + 1] ?? size) - offsets[index]!,
  );
  const openInTail = alignedStart > 0 ? unresolvedApprovalRequestEnvelopes(events) : [];
  const start = args.omitOlderPinnedEvents && openInTail.length > 0
    ? Math.min(alignedStart, events.indexOf(openInTail[0]!))
    : alignedStart;
  const windowEvents = events.slice(start);
  const tailStartOffset = offsets[start] ?? beforeOffset;
  const inWindow = new Set(windowEvents);
  const preTailUnresolved = beforeOffset > 0 && !args.omitOlderPinnedEvents
    ? (await scanTranscriptPendingInputEnvelopesBeforeOffset({
      transcriptPath: args.transcriptPath,
      sessionId: args.sessionId,
      beforeOffset,
      ...(args.signal ? { signal: args.signal } : {}),
    })).envelopes
    : [];
  const survivingPreTail = resolvePreWindowUnresolvedApprovals(preTailUnresolved, events);
  const inTailPinned = openInTail.filter((envelope) => !inWindow.has(envelope));
  const pinnedEvents = [...survivingPreTail, ...inTailPinned];
  return {
    events: windowEvents,
    pinnedEvents,
    transcriptSize: size,
    tailStartOffset,
    truncated: tailStartOffset > 0,
  };
}

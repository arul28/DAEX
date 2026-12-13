import { readSpawnCompletedNotice, type AgentChatEventEnvelope } from "../../../shared/types/chat";
import { buildDrawnRowKeyIndex } from "./chatDrawnRowIndex";
import {
  collapseChatTranscriptEvents,
  filterVisibleTranscriptRows,
  groupChatTranscriptRows,
  subagentCardKeyForLifecycleEvent,
  type ChatTranscriptGroupedEnvelope,
} from "./chatTranscriptRows";
import { CHAT_TIMELINE_ROW_GAP_PX } from "./chatUserMinimap.logic";
import { findSpawnCompletionLine } from "./spawnCompletionLines";

/** Number of extra rows to render above/below the visible viewport. */
export const CHAT_TRANSCRIPT_OVERSCAN = 5;
/**
 * Rows above the viewport in a list's first painted window (a chat open). The
 * rest of the overscan mounts in the commit after that paint.
 */
export const CHAT_TRANSCRIPT_FIRST_PAINT_OVERSCAN = 2;
export const STICK_THRESHOLD_PX = 160;
export const STICK_RESUME_THRESHOLD_PX = 24;

export function shouldAbsorbProgrammaticScrollEvent({
  scrollTop,
  programmaticTarget,
}: {
  scrollTop: number;
  programmaticTarget: number | null;
}): boolean {
  return programmaticTarget != null && Math.abs(scrollTop - programmaticTarget) < 1;
}

/** How long a reader's scroll-up keeps the list from re-pinning to the bottom. */
export const USER_SCROLL_UP_REPIN_HOLD_MS = 300;

/**
 * How long a reader's downward gesture (a wheel notch or trackpad swipe, a
 * down key, a finger moving the thread up) counts as the reader heading down.
 * Scroll events that keep moving down inside it (a fling, an animated notch,
 * momentum) extend it, so it covers the whole motion, not just its first event.
 */
export const READER_SCROLL_DOWN_INTENT_MS = 1_000;

/**
 * Whether the list follows the bottom after a scroll event it did not author.
 *
 * A pinned list stays pinned inside the wide threshold. A detached list re-pins
 * only when the READER moved the view down into the narrow resume zone
 * (`readerHeadingDown`), and never while `repinHeld` (a scroll-up gesture
 * just happened). A scroll nobody asked for that lands at the bottom (a
 * correction the browser clamped, a late bottom snap, anything that scrolls
 * the pane into view) is not the reader coming back, and does not re-pin.
 */
export function shouldStickToBottomAfterScroll({
  distanceFromBottom,
  wasStuckToBottom,
  scrolledDown,
  repinHeld,
  readerHeadingDown,
}: {
  distanceFromBottom: number;
  wasStuckToBottom: boolean;
  /** scrollTop grew since the previous scroll event. */
  scrolledDown: boolean;
  /** Within `USER_SCROLL_UP_REPIN_HOLD_MS` of a reader scroll-up gesture. */
  repinHeld: boolean;
  /** The reader is scrolling down (see `READER_SCROLL_DOWN_INTENT_MS`) or holds a press on the pane. */
  readerHeadingDown: boolean;
}): boolean {
  if (wasStuckToBottom) return distanceFromBottom < STICK_THRESHOLD_PX;
  return scrolledDown && readerHeadingDown && !repinHeld && distanceFromBottom <= STICK_RESUME_THRESHOLD_PX;
}

export function shouldKeepPinnedThroughViewportShrink({
  wasStuckToBottom,
  previousClientHeight,
  nextClientHeight,
}: {
  wasStuckToBottom: boolean;
  previousClientHeight: number;
  nextClientHeight: number;
}): boolean {
  if (!wasStuckToBottom || previousClientHeight <= 0) return false;
  return nextClientHeight < previousClientHeight - 0.5;
}

/**
 * The mounted window for `scrollTop`, over row start offsets the caller already
 * holds (`offsets[i]` = sum of `rowHeight(j) + rowGap` for j < i, as
 * `computeRowStartOffsets` builds them). O(log n) to find the first visible
 * row, so a scroll handler can ask "would the mounted rows change?" every frame
 * without rebuilding the offsets.
 */
export function calculateVirtualWindowFromOffsets({
  offsets,
  scrollTop,
  containerHeight,
  rowHeight,
  overscan = CHAT_TRANSCRIPT_OVERSCAN,
}: {
  offsets: readonly number[];
  scrollTop: number;
  containerHeight: number;
  rowHeight: (index: number) => number;
  overscan?: number;
}): {
  startIndex: number;
  endIndex: number;
  totalHeight: number;
  offsetTop: number;
} {
  const rowCount = offsets.length;
  if (rowCount <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0, offsetTop: 0 };
  }
  const totalHeight = offsets[rowCount - 1]! + rowHeight(rowCount - 1);
  const viewTop = scrollTop;
  const viewBottom = scrollTop + containerHeight;

  let lo = 0;
  let hi = rowCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const rowBottom = offsets[mid]! + rowHeight(mid);
    if (rowBottom < viewTop) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const firstVisible = lo;

  let lastVisible = firstVisible;
  while (lastVisible < rowCount - 1 && offsets[lastVisible + 1]! < viewBottom) {
    lastVisible += 1;
  }

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(rowCount, lastVisible + 1 + overscan);

  return {
    startIndex,
    endIndex,
    totalHeight,
    offsetTop: offsets[startIndex] ?? 0,
  };
}

/**
 * Window anchored to the *end* of the list, used while we're following the
 * bottom of a streaming turn. Estimate-based `scrollTop` windowing drifts on
 * long transcripts (a single rendered row whose stored height lags its real
 * DOM height desyncs the spacer math from `el.scrollTop`), which strands the
 * tail above a phantom gap and "locks" — new content keeps landing at the top
 * while the space above the composer stays empty. Anchoring directly to the
 * last row keeps the tail permanently mounted and re-measured every frame, so
 * `bottomSpacerHeight` is always 0 and the streaming indicator sits flush
 * against the final message regardless of how stale the off-screen estimates
 * upstream are.
 */
export function calculateVirtualWindowAnchoredToEnd({
  rowCount,
  containerHeight,
  rowHeight,
  overscan = CHAT_TRANSCRIPT_OVERSCAN,
  rowGap = CHAT_TIMELINE_ROW_GAP_PX,
}: {
  rowCount: number;
  containerHeight: number;
  rowHeight: (index: number) => number;
  overscan?: number;
  rowGap?: number;
}): {
  startIndex: number;
  endIndex: number;
  totalHeight: number;
  offsetTop: number;
} {
  if (rowCount <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0, offsetTop: 0 };
  }

  let total = 0;
  for (let i = 0; i < rowCount; i += 1) {
    total += rowHeight(i) + rowGap;
  }
  const totalHeight = total - rowGap;

  // Walk back from the last row until the rendered rows cover the viewport.
  let firstVisible = rowCount - 1;
  let filled = rowHeight(firstVisible);
  while (firstVisible > 0 && filled < containerHeight) {
    firstVisible -= 1;
    filled += rowHeight(firstVisible) + rowGap;
  }
  const startIndex = Math.max(0, firstVisible - overscan);

  let offsetTop = 0;
  for (let i = 0; i < startIndex; i += 1) {
    offsetTop += rowHeight(i) + rowGap;
  }

  return { startIndex, endIndex: rowCount, totalHeight, offsetTop };
}

export function reconcileMeasuredScrollTop({
  index,
  previousHeight,
  nextHeight,
  scrollTop,
  clientHeight,
  isLastRow,
  rowHeight,
  rowGap = CHAT_TIMELINE_ROW_GAP_PX,
  firstMeasure,
}: {
  index: number;
  previousHeight: number;
  nextHeight: number;
  scrollTop: number;
  clientHeight: number;
  /** The row ends the list: nothing below it for its growth to push. */
  isLastRow: boolean;
  rowHeight: (index: number) => number;
  rowGap?: number;
  /** `previousHeight` is the row's estimate: it was never measured on screen. */
  firstMeasure: boolean;
}): number {
  const delta = nextHeight - previousHeight;
  if (delta === 0) return scrollTop;

  let rowTop = 0;
  for (let i = 0; i < index; i += 1) {
    rowTop += rowHeight(i) + rowGap;
  }
  if (rowTop >= scrollTop) return scrollTop;

  const rowBottom = rowTop + previousHeight;
  // A row wholly above the viewport pushes everything the reader sees.
  if (rowBottom <= scrollTop) return Math.max(0, scrollTop + delta);
  // A row straddling the top edge holds the reader when it is the last row or
  // fills at least half the viewport (a long reply they are inside). It grows
  // where content is added (streamed text, a card, a footer at its end),
  // below what the reader is on, so the reader stays put. Only its first
  // measure, which replaces an estimate nobody read, is corrected.
  const readerInside = isLastRow || rowBottom - scrollTop >= clientHeight / 2;
  if (readerInside && !firstMeasure) return scrollTop;
  // Otherwise the reader is mostly on the rows below it, which its growth pushes.
  return Math.max(0, scrollTop + delta);
}

export function findAnchoredChatEventIndex({
  events,
  anchorEvent,
  hasFullHistory,
}: {
  events: AgentChatEventEnvelope[];
  anchorEvent: number;
  hasFullHistory: boolean;
}): number {
  if (!Number.isInteger(anchorEvent) || anchorEvent < 0) return -1;
  const sequenceIndex = events.findIndex((envelope) => envelope.sequence === anchorEvent);
  if (sequenceIndex >= 0) return sequenceIndex;
  if (!hasFullHistory) return -1;
  return anchorEvent < events.length ? anchorEvent : -1;
}

export function resolveAnchoredChatRowIndex({
  events,
  groupedRows,
  anchorEvent,
  hasFullHistory,
}: {
  events: AgentChatEventEnvelope[];
  groupedRows: ChatTranscriptGroupedEnvelope[];
  anchorEvent: number;
  hasFullHistory: boolean;
}): number {
  const eventIndex = findAnchoredChatEventIndex({ events, anchorEvent, hasFullHistory });
  if (eventIndex < 0) return -1;
  const collapsedRows = collapseChatTranscriptEvents(events.slice(0, eventIndex + 1));
  const targetRows = groupChatTranscriptRows(filterVisibleTranscriptRows(collapsedRows));
  const targetRow = targetRows[targetRows.length - 1];
  if (!targetRow) return -1;
  // A subagent card drawn inside a grid row (or folded into a stopped group)
  // resolves to that row.
  const visibleKeys = buildDrawnRowKeyIndex(groupedRows);
  // A subagent's progress or result updates its card in place, earlier in the
  // thread, so the event's row is that card, not the last row.
  const subagentCardKey = subagentCardKeyForLifecycleEvent(collapsedRows, events[eventIndex]!.event);
  const subagentCardIndex = subagentCardKey ? visibleKeys.get(subagentCardKey) : undefined;
  if (subagentCardIndex !== undefined) return subagentCardIndex;
  // A child's older "finished its turn" notice folds into its newest one,
  // which may sit further down; the anchor lands on that child's line.
  const completedChildId = readSpawnCompletedNotice(events[eventIndex]!.event)?.childSessionId;
  const completionLine = completedChildId ? findSpawnCompletionLine(groupedRows, completedChildId) : undefined;
  const completionIndex = completionLine ? visibleKeys.get(completionLine.key) : undefined;
  if (completionIndex !== undefined) return completionIndex;
  const directIndex = visibleKeys.get(targetRow.key);
  if (directIndex !== undefined) return directIndex;

  // Tool-only rows are intentionally absent from the presented transcript.
  // Keep event anchors useful by resolving a hidden target to the closest
  // visible row around it instead of treating it as missing history.
  for (let index = targetRows.length - 2; index >= 0; index -= 1) {
    const visibleIndex = visibleKeys.get(targetRows[index]!.key);
    if (visibleIndex !== undefined) return visibleIndex;
  }
  const targetMs = Date.parse(targetRow.timestamp);
  if (Number.isFinite(targetMs)) {
    const followingIndex = groupedRows.findIndex((row) => {
      const rowMs = Date.parse(row.timestamp);
      return Number.isFinite(rowMs) && rowMs >= targetMs;
    });
    if (followingIndex >= 0) return followingIndex;
  }
  return groupedRows.length > 0 ? groupedRows.length - 1 : -1;
}

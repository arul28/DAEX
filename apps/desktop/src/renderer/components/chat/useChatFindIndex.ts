/**
 * The counting half of find in a chat: keeps a `ChatFindIndex` in step with
 * the list's rows while the bar is open, and turns it into match counts.
 *
 * The index exists only while open. Closing releases it (a folded copy of the
 * whole transcript), so a chat that is not being searched holds nothing.
 * Markdown is parsed in short slices so a long chat never holds a 240 Hz
 * frame, and a streaming reply re-counts at most every `LIVE_RECOUNT_MS`.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { ChatFindIndex, computeChatFindMatches, type ChatFindMatches } from "./chatFind";
import type { ChatTranscriptGroupedEnvelope } from "./chatTranscriptRows";

/** What the list hands the find layer: its rows, without re-rendering the layer on every delta. */
export type ChatFindSourceSnapshot = {
  /** Rows before folding, in transcript order. */
  rows: readonly ChatTranscriptGroupedEnvelope[];
  /** Rows the list never draws (an earlier copy of a turn's answer). */
  excludedKeys: ReadonlySet<string>;
  /** Rows above or below the loaded ones are not in yet, so counts may grow. */
  hasUnloadedHistory: boolean;
};

export type ChatFindSource = {
  /** Find is open: page the rest of the chat in, so every match can be counted. */
  requestCompleteHistory?: () => void;
  get: () => ChatFindSourceSnapshot;
  subscribe: (listener: () => void) => () => void;
};

const EMPTY_CHAT_FIND_MATCHES: ChatFindMatches = { entries: [], total: 0 };
/** Markdown parsing per task while building the index (under one 240 Hz frame). */
const INDEX_SLICE_MS = 3;
/** Streaming re-counts at most this often. */
const LIVE_RECOUNT_MS = 300;
/** Time left before a live update may run again, when the last one ran at `lastAt`. */
const liveWaitMs = (lastAt: number): number => Math.max(0, LIVE_RECOUNT_MS - (performance.now() - lastAt));

export function useChatFindIndex({
  source,
  open,
  queryRef,
}: {
  source: ChatFindSource;
  open: boolean;
  queryRef: MutableRefObject<string>;
}) {
  const [matches, setMatches] = useState<ChatFindMatches>(EMPTY_CHAT_FIND_MATCHES);
  const matchesRef = useRef(matches);
  const [indexing, setIndexing] = useState(false);
  const [hasUnloadedHistory, setHasUnloadedHistory] = useState(false);
  const indexRef = useRef<ChatFindIndex | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const recountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const indexTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRecountAtRef = useRef(0);
  const lastFoldAtRef = useRef(0);
  const indexDueAtRef = useRef(0);
  const urgentRefoldRef = useRef(false);

  const publish = useCallback((next: ChatFindMatches) => {
    matchesRef.current = next;
    setMatches(next);
  }, []);

  /** Count what is folded with `query` (the field's latest value by default). */
  const recount = useCallback((query: string = queryRef.current, excludeStale = false): ChatFindMatches => {
    if (recountTimerRef.current) {
      clearTimeout(recountTimerRef.current);
      recountTimerRef.current = null;
    }
    lastRecountAtRef.current = performance.now();
    const next = indexRef.current
      ? computeChatFindMatches(
          indexRef.current.docs({ excludeStale: excludeStale || urgentRefoldRef.current }),
          query,
        )
      : EMPTY_CHAT_FIND_MATCHES;
    publish(next);
    return next;
  }, [publish, queryRef]);

  const scheduleRecount = useCallback(() => {
    if (recountTimerRef.current) return;
    recountTimerRef.current = setTimeout(() => {
      recountTimerRef.current = null;
      if (openRef.current) recount();
    }, liveWaitMs(lastRecountAtRef.current));
  }, [recount]);

  /** Fold rows in slices until the index is complete, recounting as it fills. */
  const runIndexing = useCallback((delayMs = 0) => {
    const dueAt = performance.now() + delayMs;
    if (indexTimerRef.current) {
      // A paced re-fold is waiting: rows that fold at once pull it forward.
      if (dueAt >= indexDueAtRef.current) return;
      clearTimeout(indexTimerRef.current);
    }
    const slice = () => {
      indexTimerRef.current = null;
      const index = indexRef.current;
      if (!openRef.current || !index) return;
      lastFoldAtRef.current = performance.now();
      if (urgentRefoldRef.current) {
        const { done } = index.refoldChanged(INDEX_SLICE_MS);
        if (!done) {
          setIndexing(true);
          scheduleRecount();
          indexDueAtRef.current = performance.now();
          indexTimerRef.current = setTimeout(slice, 0);
          return;
        }
        urgentRefoldRef.current = false;
        if (!index.hasPending()) {
          setIndexing(false);
          recount();
          return;
        }
        setIndexing(true);
        // Flush the freshly refolded count right away so queued Enter navigation
        // does not wait for the paced live-recount timer while history finishes.
        recount();
        indexDueAtRef.current = performance.now();
        indexTimerRef.current = setTimeout(slice, 0);
        return;
      }
      if (index.indexSome(INDEX_SLICE_MS)) {
        urgentRefoldRef.current = false;
        setIndexing(false);
        recount();
        return;
      }
      setIndexing(true);
      scheduleRecount();
      indexDueAtRef.current = performance.now();
      indexTimerRef.current = setTimeout(slice, 0);
    };
    indexDueAtRef.current = dueAt;
    indexTimerRef.current = setTimeout(slice, delayMs);
  }, [recount, scheduleRecount]);

  /**
   * Count for something the reader did (new words, Enter). Changed rows that
   * are waiting for their paced fold are re-folded first even when new history
   * rows are also pending, so obsolete text never matches; if the slice budget
   * runs out before every changed row is re-folded, exclude still-stale folds
   * and pull indexing forward immediately so queued navigation lands next.
   */
  const recountNow = useCallback((query?: string): ChatFindMatches => {
    const index = indexRef.current;
    let excludeStale = false;
    if (index) {
      const { done, foldedAny } = index.refoldChanged(INDEX_SLICE_MS);
      if (foldedAny) lastFoldAtRef.current = performance.now();
      if (!done) {
        excludeStale = true;
        urgentRefoldRef.current = true;
        setIndexing(true);
        runIndexing(0);
      } else {
        urgentRefoldRef.current = false;
        if (!index.hasPending()) {
          if (indexTimerRef.current) {
            clearTimeout(indexTimerRef.current);
            indexTimerRef.current = null;
          }
          setIndexing(false);
        }
      }
    }
    return recount(query, excludeStale);
  }, [recount, runIndexing]);

  const sync = useCallback((first: boolean) => {
    const index = indexRef.current;
    if (!index) return;
    const snapshot = source.get();
    setHasUnloadedHistory(snapshot.hasUnloadedHistory);
    if (!index.update(snapshot.rows, snapshot.excludedKeys)) return;
    // A streaming reply changes its row on every delta, and a fold parses the
    // whole reply. Its count shows at most every LIVE_RECOUNT_MS, so it folds at
    // that pace too, and the fold recounts. New rows (history paging in) fold at once.
    const paced = !first && index.onlyRefoldsPending() && !urgentRefoldRef.current;
    if (index.hasPending()) {
      // First sync: fold what fits in one slice now so a short chat answers
      // on the first keystroke, then finish in the background.
      if (first) index.indexSome(INDEX_SLICE_MS);
      if (index.hasPending()) {
        if (!paced) setIndexing(true);
        runIndexing(paced ? liveWaitMs(lastFoldAtRef.current) : 0);
      }
    }
    if (first) recount();
    else if (!paced) scheduleRecount();
  }, [recount, runIndexing, scheduleRecount, source]);

  const clearTimers = useCallback(() => {
    if (recountTimerRef.current) clearTimeout(recountTimerRef.current);
    if (indexTimerRef.current) clearTimeout(indexTimerRef.current);
    // Cleared, not just cancelled: a remount (React's dev double mount, a
    // parked surface coming back) must be able to schedule again.
    recountTimerRef.current = null;
    indexTimerRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) return;
    indexRef.current = new ChatFindIndex();
    sync(true);
    const unsubscribe = source.subscribe(() => sync(false));
    return () => {
      unsubscribe();
      clearTimers();
      urgentRefoldRef.current = false;
      indexRef.current = null;
      setIndexing(false);
      publish(EMPTY_CHAT_FIND_MATCHES);
    };
  }, [clearTimers, open, publish, source, sync]);

  const rowsStillFolding = useCallback(() => {
    const index = indexRef.current;
    return Boolean(index?.hasPending() && (!index.onlyRefoldsPending() || urgentRefoldRef.current));
  }, []);

  const hasStaleRefolds = useCallback(() => Boolean(indexRef.current?.hasStaleRefolds()), []);
  const urgentRefoldPending = useCallback(() => urgentRefoldRef.current, []);

  return {
    matches,
    matchesRef,
    /** Rows are still being folded or older history is still paging in: counts may grow. */
    partial: indexing || hasUnloadedHistory,
    /**
     * Read now, not from the last render's `partial`: rows are still being
     * folded (new rows, or changed rows that exceeded one slice on an explicit
     * reader action), so a count of 0 is not final yet.
     */
    rowsStillFolding,
    /** True when at least one already-folded row has newer text waiting to be re-folded. */
    hasStaleRefolds,
    /** True while a reader-triggered refold spilled past one slice and is finishing. */
    urgentRefoldPending,
    recountNow,
  };
}

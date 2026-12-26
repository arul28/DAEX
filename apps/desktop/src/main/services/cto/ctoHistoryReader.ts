import { isParentVisibleTranscriptEnvelope } from "../../../shared/chatTranscript";
import { transcriptEntriesFromEnvelopes } from "../chat/chatTranscriptEntries";
import {
  CHAT_EVENT_HISTORY_PAGE_DEFAULT_BYTES,
  readTranscriptHistoryPage,
} from "../chat/chatTranscriptHistoryPager";
import { readHistoryFileSize } from "../storage/historyCompression";
import { userMessageTextWithReview } from "../../../shared/threadComments";
import type { AgentChatEventEnvelope, AgentChatSessionSummary } from "../../../shared/types/chat";
import type { CtoHistoryEntry, CtoHistoryPage, CtoReadHistoryArgs } from "../../../shared/types/cto";

/* ── readHistory: the CTO's whole conversation, across every CTO session ── */

const CTO_HISTORY_TEXT_MAX_CHARS = 600;
const CTO_HISTORY_CACHE_MAX_SESSIONS = 12;
/**
 * Transcript bytes one readHistory call may parse going back. A page or a
 * search that runs out hands back a cursor to continue from, so a long
 * history never stalls one call.
 */
const CTO_HISTORY_CALL_BYTE_BUDGET = 8 * 1024 * 1024;
/**
 * `fullText`: the message as written (up to `CTO_HISTORY_FULL_MAX_CHARS`), so
 * `readHistory({ id })` hands back a whole reply; `searchText` is built from it
 * the first time a search reads the row.
 */
type CtoHistoryRow = {
  role: CtoHistoryEntry["role"];
  at: string;
  sessionId: string;
  offset: number;
  fullText: string;
  searchText?: string;
};
/** How much of one message a search reads; a pasted log past this is not searched. */
const CTO_HISTORY_SEARCH_MAX_CHARS = 20_000;
/** The most one full read returns; a longer message ends with a note saying so. */
const CTO_HISTORY_FULL_MAX_CHARS = 200_000;
/**
 * One CTO session's messages parsed so far: transcript bytes [start, end),
 * oldest first, each keyed by the byte offset of its first row. `start` is
 * 0 or a person's message, where the transcript parser starts fresh, so an
 * older chunk joins on without splitting a message. An ended session's
 * file never changes, so its rows are kept as they are; the live one only
 * parses again from its newest person message (`tailFrom`) when it grows.
 */
type CtoHistoryState = { path: string; start: number; end: number; tailFrom: number; rows: CtoHistoryRow[] };

export type CtoHistoryReaderDeps = {
  /** Every CTO session of this project, newest first. */
  listCtoSessions: () => Promise<Array<Pick<AgentChatSessionSummary, "sessionId" | "status">>>;
  /** The session's transcript file, or null when it has none. */
  resolveTranscriptPath: (sessionId: string) => Promise<string | null>;
};

const isFreshTranscriptStart = (envelope: AgentChatEventEnvelope): boolean =>
  envelope.event.type === "user_message" && !envelope.event.steerId?.trim();

/** Rows of one transcript read back from `before` through the byte pager until `stop` says enough. */
const readCtoTranscriptBack = async (
  sessionId: string,
  transcriptPath: string,
  before: number,
  stop: (rows: Array<{ envelope: AgentChatEventEnvelope; offset: number }>, startOffset: number) => boolean,
): Promise<{ rows: Array<{ envelope: AgentChatEventEnvelope; offset: number }>; startOffset: number }> => {
  const rows: Array<{ envelope: AgentChatEventEnvelope; offset: number }> = [];
  let cursor = before;
  while (cursor > 0) {
    const page = await readTranscriptHistoryPage({
      transcriptPath,
      sessionId,
      beforeOffset: cursor,
      maxBytes: CHAT_EVENT_HISTORY_PAGE_DEFAULT_BYTES,
    });
    rows.unshift(...page.envelopes.map((envelope, index) => ({
      envelope,
      offset: page.envelopeStartOffsets[index] ?? page.startOffset,
    })).filter(({ envelope }) => isParentVisibleTranscriptEnvelope(envelope)));
    cursor = page.startOffset;
    if (stop(rows, cursor)) break;
  }
  return { rows, startOffset: cursor };
};

/** What a search reads of a message: its first `CTO_HISTORY_SEARCH_MAX_CHARS`, whitespace collapsed, lower case. */
const searchTextOf = (text: string): string =>
  text.replace(/\s+/g, " ").trim().slice(0, CTO_HISTORY_SEARCH_MAX_CHARS).toLowerCase();

/**
 * The transcript rows as history rows, oldest first. `mergedOut`, when given,
 * gets each row's offset mapped to the offsets of the later fragments merged
 * into it, so an id naming a fragment finds its message.
 */
const ctoHistoryRowsFrom = (
  sessionId: string,
  rows: Array<{ envelope: AgentChatEventEnvelope; offset: number }>,
  mergedOut?: Map<number, readonly number[]>,
): CtoHistoryRow[] => {
  const offsetByEnvelope = new WeakMap<AgentChatEventEnvelope, number>();
  for (const row of rows) offsetByEnvelope.set(row.envelope, row.offset);
  const offsets: Array<number | null> = [];
  const entries = transcriptEntriesFromEnvelopes(sessionId, rows.map((row) => row.envelope), {
    sourceOffsetForEnvelope: (envelope) => offsetByEnvelope.get(envelope) ?? null,
    onEntrySourceOffset: (offset, merged) => {
      offsets.push(offset);
      if (mergedOut && offset != null && merged.length > 0) mergedOut.set(offset, merged);
    },
  });
  const fallbackOffset = rows[0]?.offset ?? 0;
  return entries
    .map((entry, index): CtoHistoryRow => {
      const raw = (entry.role === "user" ? userMessageTextWithReview(entry) : entry.text).trim();
      return {
        role: entry.role,
        at: entry.timestamp,
        sessionId,
        offset: offsets[index] ?? fallbackOffset,
        ...(raw.length > CTO_HISTORY_FULL_MAX_CHARS
          ? {
            fullText: `${raw.slice(0, CTO_HISTORY_FULL_MAX_CHARS)}\n… (the rest of this ${raw.length.toLocaleString("en-US")}-character message is not shown)`,
            // Built from the whole message: the cut above must not hide a word a search reaches.
            searchText: searchTextOf(raw),
          }
          : { fullText: raw }),
      };
    })
    .filter((entry) => entry.fullText.length > 0)
    .sort((a, b) => a.offset - b.offset);
};

/** The first window `readCtoHistoryRowAt` reads past a message, and the most it grows to. */
const CTO_HISTORY_ROW_WINDOW_BYTES = 1024 * 1024;
const CTO_HISTORY_ROW_WINDOW_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The whole message at `offset`, read where it lies, so a by-id read is never
 * a fragment the cache split at a budget edge. A person's message is one row
 * and comes back as it is. Any other parses from the person message at or
 * before `offset`, as a cached chunk does, through windows that grow past it
 * until the next person message closes it or the file ends. An `offset` inside
 * a message (a cached fragment's id) names the message that holds it. Leaves
 * the cache alone.
 */
const readCtoHistoryRowAt = async (
  sessionId: string,
  transcriptPath: string,
  offset: number,
  fileEnd: number,
): Promise<CtoHistoryRow | null> => {
  // An offset past the file's end names nothing (a live transcript can shrink).
  if (offset < 0 || offset >= fileEnd) return null;
  for (let window = CTO_HISTORY_ROW_WINDOW_BYTES; ; window *= 4) {
    const before = Math.min(fileEnd, offset + window);
    const read = await readCtoTranscriptBack(sessionId, transcriptPath, before, (rows, startOffset) =>
      startOffset === 0 || rows.some((row) => row.offset <= offset && isFreshTranscriptStart(row.envelope)));
    const at = read.rows.find((row) => row.offset === offset);
    if (at && isFreshTranscriptStart(at.envelope)) {
      return ctoHistoryRowsFrom(sessionId, [at]).find((row) => row.offset === offset) ?? null;
    }
    const opener = [...read.rows].reverse().find((row) => row.offset <= offset && isFreshTranscriptStart(row.envelope));
    const closer = read.rows.find((row) => row.offset > offset && isFreshTranscriptStart(row.envelope));
    if (closer || before >= fileEnd) {
      const chunk = read.rows.filter((row) => row.offset >= (opener?.offset ?? 0) && (!closer || row.offset < closer.offset));
      const merged = new Map<number, readonly number[]>();
      const rows = ctoHistoryRowsFrom(sessionId, chunk, merged);
      // The message that holds the envelope at `offset`, by identity: streamed
      // messages can interleave, so the nearest earlier row may be another one.
      return rows.find((row) => row.offset === offset || merged.get(row.offset)?.includes(offset))
        ?? [...rows].reverse().find((row) => row.offset <= offset)
        ?? null;
    }
    if (window >= CTO_HISTORY_ROW_WINDOW_MAX_BYTES) return null;
  }
};

/**
 * Parses the chunk before `state.start`, back to the nearest person message
 * (or the file's head, or the budget), and puts its rows in front. Returns
 * how many rows it added.
 */
const extendCtoHistoryBack = async (
  sessionId: string,
  state: CtoHistoryState,
  budget: { bytes: number },
): Promise<number> => {
  if (state.start <= 0 || budget.bytes <= 0) return 0;
  const before = state.start;
  const read = await readCtoTranscriptBack(sessionId, state.path, before, (rows, startOffset) =>
    startOffset === 0
    || before - startOffset >= budget.bytes
    || rows.some((row) => isFreshTranscriptStart(row.envelope)));
  budget.bytes -= before - read.startOffset;
  // Past the budget with no person message in reach, the chunk is taken as
  // it is; a message that started before it reads as two.
  const boundary = read.startOffset === 0
    ? 0
    : read.rows.find((row) => isFreshTranscriptStart(row.envelope))?.offset ?? read.startOffset;
  const chunk = read.rows.filter((row) => row.offset >= boundary);
  const added = ctoHistoryRowsFrom(sessionId, chunk);
  if (state.start === state.end) {
    const lastFresh = [...chunk].reverse().find((row) => isFreshTranscriptStart(row.envelope));
    state.tailFrom = lastFresh?.offset ?? boundary;
  }
  state.rows = [...added, ...state.rows];
  state.start = boundary;
  return added.length;
};

const ctoHistoryCursor = (sessionId: string, offset: number): string => `${sessionId}@${offset}`;

const parseCtoHistoryCursor = (cursor: string): { sessionId: string; offset: number } | null => {
  const at = cursor.lastIndexOf("@");
  if (at <= 0) return null;
  const offset = Number(cursor.slice(at + 1));
  return Number.isFinite(offset) ? { sessionId: cursor.slice(0, at), offset } : null;
};

const collapsedText = (row: CtoHistoryRow): string => row.fullText.replace(/\s+/g, " ").trim();

const ctoHistorySearchText = (row: CtoHistoryRow): string => (row.searchText ??= searchTextOf(row.fullText));

/** A page entry: the excerpt, plus the id that reads the whole message when it was cut. */
const ctoHistoryEntryOf = (row: CtoHistoryRow): CtoHistoryEntry => {
  const text = collapsedText(row);
  const truncated = text.length > CTO_HISTORY_TEXT_MAX_CHARS;
  return {
    id: ctoHistoryCursor(row.sessionId, row.offset),
    role: row.role,
    text: truncated ? `${text.slice(0, CTO_HISTORY_TEXT_MAX_CHARS - 1)}…` : text,
    at: row.at,
    sessionId: row.sessionId,
    ...(truncated ? { truncated: true } : {}),
  };
};

/**
 * The CTO's history reader. It keeps the parsed state of the most recent CTO
 * sessions between calls, so one instance lives as long as the chat service.
 */
export function createCtoHistoryReader({ listCtoSessions, resolveTranscriptPath }: CtoHistoryReaderDeps) {
  const ctoHistoryCache = new Map<string, CtoHistoryState>();
  let ctoHistoryQueue: Promise<unknown> = Promise.resolve();

  /** A session's parsed state, its live tail brought up to date. Null when it has no transcript. */
  const loadCtoHistoryState = async (sessionId: string, live: boolean): Promise<CtoHistoryState | null> => {
    let state = ctoHistoryCache.get(sessionId) ?? null;
    if (!state || live) {
      const transcriptPath = await resolveTranscriptPath(sessionId);
      if (!transcriptPath) return null;
      let size: number;
      try {
        size = await readHistoryFileSize(transcriptPath);
      } catch {
        return null;
      }
      if (!state || state.path !== transcriptPath || size < state.end) {
        state = { path: transcriptPath, start: size, end: size, tailFrom: size, rows: [] };
      } else if (size > state.end) {
        if (state.start === state.end) {
          state.start = state.end = state.tailFrom = size;
        } else {
          // Parse again from the newest person message: the turn it opened may
          // have streamed more of a message the last read already holds.
          const tailFrom = state.tailFrom;
          const tail = await readCtoTranscriptBack(sessionId, transcriptPath, size, (_rows, startOffset) => startOffset <= tailFrom);
          const tailRows = tail.rows.filter((row) => row.offset >= tailFrom);
          const lastFresh = [...tailRows].reverse().find((row) => isFreshTranscriptStart(row.envelope));
          state.rows = [...state.rows.filter((row) => row.offset < tailFrom), ...ctoHistoryRowsFrom(sessionId, tailRows)];
          state.tailFrom = lastFresh?.offset ?? tailFrom;
          state.end = size;
        }
      }
    }
    ctoHistoryCache.delete(sessionId);
    ctoHistoryCache.set(sessionId, state);
    while (ctoHistoryCache.size > CTO_HISTORY_CACHE_MAX_SESSIONS) {
      const oldest = ctoHistoryCache.keys().next().value;
      if (oldest === undefined) break;
      ctoHistoryCache.delete(oldest);
    }
    return state;
  };

  /**
   * Page or search the CTO's conversation: the current CTO session and every
   * older one of this project, newest first. The cursor names a session and
   * a byte offset in its transcript, so entries written between two calls do
   * not shift the next page. A call parses at most
   * `CTO_HISTORY_CALL_BYTE_BUDGET` of older transcript; past it, the page
   * ends early with a cursor to go on from.
   */
  const readCtoHistoryNow = async (args: CtoReadHistoryArgs): Promise<CtoHistoryPage> => {
    const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
    const sessions = await listCtoSessions();
    const budget = { bytes: CTO_HISTORY_CALL_BYTE_BUDGET };
    const id = args.id?.trim() || null;
    if (id) {
      // One message in full, by the `id` a page entry carries.
      const target = parseCtoHistoryCursor(id);
      const session = target ? sessions.find((candidate) => candidate.sessionId === target.sessionId) : undefined;
      if (!target || !session) return { entries: [], nextBefore: null };
      const state = await loadCtoHistoryState(session.sessionId, session.status !== "ended");
      if (!state) return { entries: [], nextBefore: null };
      const row = await readCtoHistoryRowAt(session.sessionId, state.path, target.offset, state.end);
      if (row) return { entries: [{ ...ctoHistoryEntryOf(row), text: row.fullText, truncated: false }], nextBefore: null };
      // Too far from its turn's end to rebuild: the cached row, which may be
      // only part of the message, says so.
      const cached = target.offset < state.end ? state.rows.find((candidate) => candidate.offset === target.offset) : undefined;
      return cached
        ? { entries: [{ ...ctoHistoryEntryOf(cached), text: cached.fullText, truncated: true }], nextBefore: null }
        : { entries: [], nextBefore: null };
    }
    const before = args.before?.trim() || null;
    let startIndex = 0;
    let bound = Number.POSITIVE_INFINITY;
    if (before) {
      const cursor = parseCtoHistoryCursor(before);
      startIndex = cursor ? sessions.findIndex((session) => session.sessionId === cursor.sessionId) : -1;
      if (!cursor || startIndex < 0) return { entries: [], nextBefore: null };
      bound = cursor.offset;
    }
    const countBefore = (rows: CtoHistoryRow[], limitOffset: number): number => {
      let count = 0;
      while (count < rows.length && rows[count]!.offset < limitOffset) count += 1;
      return count;
    };
    const words = (args.query ?? "").toLowerCase().split(/\s+/).filter((word) => word.length > 0);

    if (!words.length) {
      const out: CtoHistoryRow[] = [];
      for (let index = startIndex; index < sessions.length; index += 1) {
        const session = sessions[index]!;
        const state = await loadCtoHistoryState(session.sessionId, session.status !== "ended");
        if (!state) continue;
        const sessionBound = index === startIndex ? bound : Number.POSITIVE_INFINITY;
        while (countBefore(state.rows, sessionBound) < limit - out.length && state.start > 0 && budget.bytes > 0) {
          await extendCtoHistoryBack(session.sessionId, state, budget);
        }
        const available = countBefore(state.rows, sessionBound);
        const take = Math.min(limit - out.length, available);
        out.push(...state.rows.slice(available - take, available).reverse());
        if (out.length >= limit) {
          const more = available > take || state.start > 0 || index < sessions.length - 1;
          return { entries: out.map(ctoHistoryEntryOf), nextBefore: more ? ctoHistoryCursor(session.sessionId, out[out.length - 1]!.offset) : null };
        }
        if (state.start > 0) {
          // Out of budget before this session's head: go on from here next call.
          const oldest = out[out.length - 1];
          return {
            entries: out.map(ctoHistoryEntryOf),
            nextBefore: oldest && oldest.sessionId === session.sessionId
              ? ctoHistoryCursor(session.sessionId, oldest.offset)
              : ctoHistoryCursor(session.sessionId, state.start),
          };
        }
      }
      return { entries: out.map(ctoHistoryEntryOf), nextBefore: null };
    }

    const out: CtoHistoryEntry[] = [];
    const shown = new Set<string>();
    let hits = 0;
    let lastHit: string | null = null;
    for (let index = startIndex; index < sessions.length; index += 1) {
      const session = sessions[index]!;
      const state = await loadCtoHistoryState(session.sessionId, session.status !== "ended");
      if (!state) continue;
      const sessionBound = index === startIndex ? bound : Number.POSITIVE_INFINITY;
      let at = countBefore(state.rows, sessionBound) - 1;
      while (true) {
        // Keep the entry before a hit in reach for its neighbour line.
        if (at <= 0 && state.start > 0 && budget.bytes > 0) {
          at += await extendCtoHistoryBack(session.sessionId, state, budget);
          if (at <= 0 && state.start > 0 && budget.bytes > 0) continue;
        }
        if (at < 0) break;
        const entry = state.rows[at]!;
        const haystack = ctoHistorySearchText(entry);
        if (words.every((word) => haystack.includes(word))) {
          if (hits >= limit) return { entries: out, nextBefore: lastHit };
          hits += 1;
          lastHit = ctoHistoryCursor(session.sessionId, entry.offset);
          for (const near of [at + 1, at, at - 1]) {
            const neighbour = state.rows[near];
            if (!neighbour || neighbour.offset >= sessionBound) continue;
            const key = ctoHistoryCursor(session.sessionId, neighbour.offset);
            if (shown.has(key)) continue;
            shown.add(key);
            out.push({ ...ctoHistoryEntryOf(neighbour), match: near === at });
          }
        }
        at -= 1;
      }
      if (state.start > 0) {
        // Out of budget: everything from `start` on in this session was searched.
        return { entries: out, nextBefore: ctoHistoryCursor(session.sessionId, state.start) };
      }
    }
    return { entries: out, nextBefore: null };
  };

  /** One readHistory at a time: calls share the parsed states they extend. */
  const readCtoHistory = (args: CtoReadHistoryArgs = {}): Promise<CtoHistoryPage> => {
    const run = ctoHistoryQueue.then(() => readCtoHistoryNow(args));
    ctoHistoryQueue = run.catch(() => undefined);
    return run;
  };

  return { readCtoHistory };
}

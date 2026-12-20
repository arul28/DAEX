import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { ADE_DEEPLINK_SCHEME, buildDeeplink } from "../../../shared/deeplinks";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import type {
  SearchDocKind,
  SearchMatchRange,
  SearchQueryArgs,
  SearchResultItem
} from "../../../shared/types/search";
import { SEARCH_DOC_KINDS, isSearchDocKind } from "../../../shared/types/search";
import { hasColumn, hasTable, openReadOnlyDatabase } from "../projects/readOnlySqlite";
import { openSearchIndexDbReadOnly } from "./searchIndexDb";
import {
  buildFtsMatchExpression,
  isMatchAllQuery,
  parseSearchQuery,
  type ParsedSearchQuery
} from "./searchQueryParser";
import {
  RANK_TIER_BODY,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  extractSnippetRanges,
  rankCandidates,
  rankQueryText,
  titleRankTier
} from "./searchRanking";

/**
 * The read side of the search index: one SQL owner for the FTS candidate
 * query, shared by the live service (its own read-write handle) and by
 * `querySearchIndexReadOnly`, which answers for a project whose runtime is not
 * loaded by reading its index file directly.
 */

const FTS_KINDS: readonly SearchDocKind[] = ["chat", "terminal", "pr", "commit", "branch"];

/**
 * Every doc kind `querySearchIndexReadOnly` can answer without booting a
 * project runtime: the core FTS kinds plus cached `lane` (from `search-index.db`
 * or read-only `ade.db`), file names, proof and automation metadata.
 */
export const READ_ONLY_INDEX_KINDS: readonly SearchDocKind[] = [
  "chat",
  "terminal",
  "pr",
  "commit",
  "branch",
  "lane",
  "file",
  "artifact",
  "automation"
];

const FTS_CANDIDATE_LIMIT = 400;
const COLD_FTS_CANDIDATE_LIMIT_MIN = 80;
const TITLE_SCAN_LIMIT = 400;
const MATCH_ALL_LIMIT = 200;
const PR_NUMBER_LOOKUP_LIMIT = 50;
const COLD_LANES_CACHE_MAX = 256;
const COLD_LANES_LIMIT = 500;
const PR_TAG_RE = /^#(\d+)(?:\s|$)/;
const HASH_PR_TERM_RE = /^#(\d+)$/;
const BARE_PR_TERM_RE = /^(\d+)$/;

/** Runs one read against an open index; the caller owns the handle. */
export type SearchIndexAll = <T>(sql: string, params?: Array<string | number | null>) => T[];

type DocRow = {
  doc_id: string;
  kind: string;
  lane_id: string | null;
  lane_name: string | null;
  session_id: string | null;
  title: string;
  rank_title: string | null;
  snippet_source: string | null;
  deep_link: string;
  updated_at: string;
};

type FtsDocRow = DocRow & { id: number; score: number };

export type FtsSnippetRef = {
  rowId: number;
  matchExpr: string;
};

export type SearchCandidate = {
  docId: string;
  kind: SearchDocKind;
  title: string;
  rankTitle: string;
  laneId: string | null;
  laneName: string | null;
  sessionId: string | null;
  deepLink: string;
  updatedAt: string;
  bm25: number;
  snippet: string;
  matchRanges: SearchMatchRange[];
  /** Internal FTS reference for deferred snippet hydration after ranking + paging. */
  ftsSnippetRef?: FtsSnippetRef;
};

export const effectiveSearchKinds = (args: SearchQueryArgs, parsed: ParsedSearchQuery): SearchDocKind[] => {
  const suppliedKinds = args.kinds ?? [];
  const fromArgs = suppliedKinds.filter(isSearchDocKind);
  // A supplied kinds array whose entries are all invalid (e.g. ["termnal"])
  // must not silently broaden into the default all-kind set — mirror the
  // inline `kind:bogus` reject in query() and match nothing instead.
  if (suppliedKinds.length > 0 && fromArgs.length === 0) return [];
  const fromQuery = parsed.kinds;
  if (fromArgs.length > 0 && fromQuery.length > 0) {
    const intersection = fromArgs.filter((kind) => fromQuery.includes(kind));
    return intersection.length > 0 ? intersection : [];
  }
  if (fromArgs.length > 0) return fromArgs;
  if (fromQuery.length > 0) return fromQuery;
  // Linear delegation is opt-in: it can hit the network, so the default
  // kind set excludes it.
  return SEARCH_DOC_KINDS.filter((kind) => kind !== "linear");
};

/**
 * PR docs store `title = "#1183 Fix quota"` and `rank_title = "Fix quota"`.
 * Pick whichever of `[rank_title, "#1183", title]` yields the highest rank tier
 * for `normalizedQuery` so `#1183` ranks exact-title (5), `#118` ranks prefix (3),
 * `1183` ranks whole-word (4), and `"Fix quota"` keeps exact-title (5) — on both
 * live and already-indexed cold `search-index.db` files without a schema bump.
 */
function effectiveRankTitleForRow(row: DocRow, normalizedQuery: string): string {
  const base = row.rank_title ?? "";
  if (row.kind !== "pr" || !normalizedQuery) return base;
  const tagMatch = PR_TAG_RE.exec(row.title.trim());
  if (!tagMatch) return base;
  const prTag = `#${tagMatch[1]}`;
  let best = base;
  let bestTier = base ? titleRankTier(base, normalizedQuery) : 0;
  for (const candidateTitle of [prTag, row.title]) {
    const tier = titleRankTier(candidateTitle, normalizedQuery);
    if (tier > bestTier) {
      bestTier = tier;
      best = candidateTitle;
    }
  }
  return best;
}

const docRowToCandidate = (
  row: DocRow,
  bm25: number,
  normalizedQuery: string,
  ftsSnippetRef?: FtsSnippetRef
): SearchCandidate => ({
  docId: row.doc_id,
  kind: row.kind as SearchDocKind,
  title: row.title,
  rankTitle: effectiveRankTitleForRow(row, normalizedQuery),
  laneId: row.lane_id,
  laneName: row.lane_name,
  sessionId: row.session_id,
  deepLink: row.deep_link,
  updatedAt: row.updated_at,
  bm25,
  snippet: (row.snippet_source ?? "").slice(0, 240),
  matchRanges: [],
  ...(ftsSnippetRef ? { ftsSnippetRef } : {})
});

const SNIPPET_WINDOW_TOKENS = 14;
const SNIPPET_MAX_CHARS = 180;
// Match SQLite FTS5 `unicode61` tokenization: letters and digits are token
// characters while `_` and punctuation act as separators.
const TOKEN_CHAR_RE = /[\p{L}\p{N}]/u;
const SPACE_CHAR_RE = /\s/;

type SnippetNeedle = { text: string; isPhrase: boolean };

function isTokenCharAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90)) {
    return true;
  }
  if (code < 128) return false;
  // Decode full Unicode code point when `index` lands on either half of a
  // UTF-16 surrogate pair (e.g. non-BMP letters/ideographs).
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return TOKEN_CHAR_RE.test(text.slice(index, index + 2));
  } else if (code >= 0xdc00 && code <= 0xdfff && index > 0) {
    const high = text.charCodeAt(index - 1);
    if (high >= 0xd800 && high <= 0xdbff) return TOKEN_CHAR_RE.test(text.slice(index - 1, index + 1));
  }
  return TOKEN_CHAR_RE.test(text[index] ?? "");
}

function isSpaceCharAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || code === 9 || code === 10 || code === 13) return true;
  if (code < 128) return false;
  return SPACE_CHAR_RE.test(text[index] ?? "");
}

const UNICODE61_TOKEN_RE = /[\p{L}\p{N}]+/gu;

function extractUnicode61Tokens(value: string): string[] {
  return value.match(UNICODE61_TOKEN_RE) ?? [];
}

/**
 * Mirror SQLite FTS5's `unicode61` tokenizer when building JS snippet needles.
 * Passing raw punctuation-bearing terms like `#42`, `foo-bar`, or `file.ts`
 * literally caused `buildBodySnippetFromText` to miss on docs that matched the
 * stripped FTS5 tokens (`42`, `foo_bar`), falling back to per-row SQLite
 * `snippet()` queries (measured >150 ms for 60 rows on `#42`).
 */
function buildSnippetNeedles(parsed: ParsedSearchQuery): SnippetNeedle[] {
  const needles: SnippetNeedle[] = [];
  for (const phrase of parsed.phrases) {
    const norm = phrase.trim().toLowerCase();
    if (!norm) continue;
    const tokens = extractUnicode61Tokens(norm);
    if (tokens.length === 0) continue;
    // Keep clean whitespace-separated phrases verbatim so the highlight range
    // covers the full phrase; split punctuation-wrapped phrases into tokens.
    if (tokens.join(" ") === norm) {
      needles.push({ text: norm, isPhrase: true });
    } else {
      for (const token of tokens) needles.push({ text: token, isPhrase: true });
    }
  }
  for (const term of parsed.terms) {
    const norm = term.trim().toLowerCase();
    if (!norm) continue;
    const tokens = extractUnicode61Tokens(norm);
    if (tokens.length === 0) continue;
    for (let i = 0; i < tokens.length; i += 1) {
      // For `"foo-bar"*`, FTS5 matches whole `"foo"` followed by prefix `"bar"*`.
      needles.push({ text: tokens[i]!, isPhrase: i < tokens.length - 1 });
    }
  }
  return needles;
}

/**
 * Fast JS snippet + match-range extraction over an FTS document body, matching
 * SQLite's `snippet(docs_fts, 1, ..., '…', 14)` windowing without calling
 * FTS5's tokenizer on every row during `ORDER BY`. Returns `null` when a
 * porter-stemmed, diacritic-folded, or length-changing case-folded term has no
 * exact offset-preserving hit in `body`, so the caller falls back to SQLite's
 * `snippet()` for that row only.
 */
function buildBodySnippetFromText(
  body: string,
  needles: readonly SnippetNeedle[]
): { snippet: string; matchRanges: SearchMatchRange[] } | null {
  if (!body || needles.length === 0) return null;

  const lower = body.toLowerCase();
  // Guard against Unicode case-folding that changes UTF-16 length (e.g. `İ` -> `i\u0307`),
  // which would shift slice/highlight indices; fall back to SQLite `snippet()`.
  if (lower.length !== body.length) return null;

  let firstHitStart = -1;
  let firstHitEnd = -1;
  let matchedNeedles = 0;

  for (const needle of needles) {
    let from = 0;
    let needleMatched = false;
    while (from < lower.length) {
      const idx = lower.indexOf(needle.text, from);
      if (idx === -1) break;
      const beforeOk = idx === 0 || !isTokenCharAt(lower, idx - 1);
      let end = idx + needle.text.length;
      if (!needle.isPhrase) {
        while (end < lower.length && isTokenCharAt(lower, end)) end += 1;
      }
      const afterOk = !needle.isPhrase || end >= lower.length || !isTokenCharAt(lower, end);
      if (beforeOk && afterOk) {
        needleMatched = true;
        if (firstHitStart === -1 || idx < firstHitStart) {
          firstHitStart = idx;
          firstHitEnd = end;
        }
        break;
      }
      from = idx + 1;
    }
    if (needleMatched) matchedNeedles += 1;
  }

  // If any query term/phrase did not match literally in `body` (e.g. a mixed
  // query like `connected fix` matching `connect fix` via porter stemming),
  // fall back to SQLite's FTS5 `snippet()` so stemmed terms are highlighted too.
  if (firstHitStart === -1 || matchedNeedles < needles.length) return null;

  // Walk backward a few tokens from the first hit and forward up to ~14 tokens
  // (capped at SNIPPET_MAX_CHARS) on whitespace boundaries.
  let winStart = firstHitStart;
  let backTokens = 0;
  while (winStart > 0 && backTokens < 4 && firstHitStart - winStart < 48) {
    const prev = winStart - 1;
    if (isSpaceCharAt(body, prev) && !isSpaceCharAt(body, winStart)) {
      backTokens += 1;
    }
    winStart = prev;
  }
  if (winStart > 0) {
    while (winStart < firstHitStart && !isSpaceCharAt(body, winStart)) winStart += 1;
    while (winStart < firstHitStart && isSpaceCharAt(body, winStart)) winStart += 1;
  }

  let winEnd = Math.max(firstHitEnd, winStart);
  let fwdTokens = 0;
  while (winEnd < body.length && fwdTokens < SNIPPET_WINDOW_TOKENS && winEnd - winStart < SNIPPET_MAX_CHARS) {
    if (isSpaceCharAt(body, winEnd) && winEnd > winStart && !isSpaceCharAt(body, winEnd - 1)) {
      fwdTokens += 1;
    }
    winEnd += 1;
  }
  if (winEnd < body.length) {
    while (winEnd > firstHitEnd && !isSpaceCharAt(body, winEnd)) winEnd -= 1;
    while (winEnd > firstHitEnd && isSpaceCharAt(body, winEnd - 1)) winEnd -= 1;
  }

  const rawSlice = body.slice(winStart, winEnd).trim();
  if (!rawSlice) return null;
  const prefix = winStart > 0 ? "…" : "";
  const suffix = winEnd < body.length ? "…" : "";
  const snippet = `${prefix}${rawSlice}${suffix}`;
  const lowerSnippet = snippet.toLowerCase();
  if (lowerSnippet.length !== snippet.length) return null;

  // Collect all non-overlapping highlighted spans in the window.
  const ranges: SearchMatchRange[] = [];
  const maxEnd = snippet.length - suffix.length;
  for (const needle of needles) {
    let from = prefix.length;
    while (from < maxEnd) {
      const idx = lowerSnippet.indexOf(needle.text, from);
      if (idx === -1 || idx >= maxEnd) break;
      const beforeOk = idx === prefix.length || !isTokenCharAt(lowerSnippet, idx - 1);
      let matchEnd = idx + needle.text.length;
      if (!needle.isPhrase) {
        // FTS5 bare terms are prefix queries (`foo*`), so highlight the full matched token.
        while (matchEnd < maxEnd && isTokenCharAt(lowerSnippet, matchEnd)) matchEnd += 1;
      }
      const afterOk = !needle.isPhrase || matchEnd >= maxEnd || !isTokenCharAt(lowerSnippet, matchEnd);
      if (beforeOk && afterOk) {
        ranges.push({ start: idx, end: matchEnd });
        from = matchEnd;
      } else {
        from = idx + 1;
      }
    }
  }
  if (ranges.length === 0) return null;
  if (ranges.length > 1) ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SearchMatchRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return { snippet, matchRanges: merged };
}

/**
 * Hydrate snippets + highlight ranges ONLY for the final ranked page of FTS
 * candidates. Joins `docs` on `id = docs_fts.rowid` and verifies `doc_id` so a
 * concurrent rebuild/delete that reuses an SQLite rowid during async lookups
 * can never leak another document's snippet into a candidate.
 */
export function hydrateFtsSnippets<T extends SearchCandidate>(
  all: SearchIndexAll,
  candidates: T[],
  parsed: ParsedSearchQuery
): void {
  const byRowId = new Map<number, { ref: FtsSnippetRef; group: T[] }>();
  for (const candidate of candidates) {
    const ref = candidate.ftsSnippetRef;
    if (!ref) continue;
    const entry = byRowId.get(ref.rowId);
    if (entry) entry.group.push(candidate);
    else byRowId.set(ref.rowId, { ref, group: [candidate] });
  }
  if (byRowId.size === 0) return;

  const uniqueIds = Array.from(byRowId.keys());
  const rowById = new Map<number, { docId: string; updatedAt: string; body: string }>();
  const CHUNK_SIZE = 200;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = all<{ id: number; doc_id: string; updated_at: string; body: string | null }>(
      `SELECT d.id, d.doc_id, d.updated_at, docs_fts.body
       FROM docs_fts
       JOIN docs d ON d.id = docs_fts.rowid
       WHERE docs_fts.rowid IN (${placeholders})`,
      chunk
    );
    for (const row of rows) {
      if (typeof row.body === "string") {
        rowById.set(row.id, { docId: row.doc_id, updatedAt: row.updated_at, body: row.body });
      }
    }
  }

  const needles = buildSnippetNeedles(parsed);
  const fallbacks: Array<{ ref: FtsSnippetRef; docId: string; updatedAt: string; group: T[] }> = [];
  for (const [id, { ref, group }] of byRowId) {
    const fetched = rowById.get(id);
    if (!fetched) continue;
    const matchedGroup = group.filter(
      (candidate) => candidate.docId === fetched.docId && candidate.updatedAt === fetched.updatedAt
    );
    if (matchedGroup.length === 0) continue;
    const built = fetched.body ? buildBodySnippetFromText(fetched.body, needles) : null;
    if (built) {
      for (const candidate of matchedGroup) {
        candidate.snippet = built.snippet;
        candidate.matchRanges = built.matchRanges;
      }
    } else if (fetched.body.trim()) {
      fallbacks.push({ ref, docId: fetched.docId, updatedAt: fetched.updatedAt, group: matchedGroup });
    }
  }

  // Stemmed / folded fallback: use SQLite's FTS5 snippet() only for the rare
  // rows where the query matched via porter stemming or case-folding expansion.
  // Keep `docs_fts.rowid = ?` per row (never `rowid IN (...)`) so SQLite FTS5
  // uses direct docid seek instead of re-scanning the full MATCH posting list.
  for (const { ref, docId, updatedAt, group } of fallbacks) {
    const rows = all<{ marked: string | null }>(
      `SELECT snippet(docs_fts, 1, '${SNIPPET_MARK_START}', '${SNIPPET_MARK_END}', '…', ${SNIPPET_WINDOW_TOKENS}) AS marked
       FROM docs_fts
       JOIN docs d ON d.id = docs_fts.rowid
       WHERE docs_fts MATCH ? AND docs_fts.rowid = ? AND d.doc_id = ? AND d.updated_at = ?`,
      [ref.matchExpr, ref.rowId, docId, updatedAt]
    );
    const marked = rows[0]?.marked ?? null;
    if (!marked) continue;
    const fromMarked = extractSnippetRanges(marked);
    if (!fromMarked.snippet.trim()) continue;
    for (const candidate of group) {
      candidate.snippet = fromMarked.snippet;
      candidate.matchRanges = fromMarked.matchRanges;
    }
  }
}

/** The scope filters a caller applies on top of the query itself. */
export type FtsScope = {
  /** A lane id, already resolved; null for every lane. */
  laneId: string | null;
  sessionId: string | null;
  /** Restrict chat and terminal hits to one chat session. */
  scopeChatSessionId: string | null;
  /** Drop chat and terminal content, keeping metadata kinds only. */
  excludeSessionContent: boolean;
};

export type QueryFtsOptions = {
  /** Override the default live FTS kind set (used by read-only cold queries). */
  ftsKindsOverride?: readonly SearchDocKind[];
  /** Override the FTS candidate cap (defaults to 400). */
  candidateLimit?: number;
  /**
   * When false, skips the secondary `GROUP BY d.kind` count scan on capped
   * queries and derives lower-bound totals from the returned candidate set.
   * Defaults to true.
   */
  includeExactTotals?: boolean;
  /**
   * When true and no row-level filter is active across all indexed kinds, avoids
   * joining `docs` during FTS5 top-K probing.
   */
  allowUnfilteredFtsFastPath?: boolean;
  /**
   * Desktop page size. With approximate totals, bound common-term scans to
   * this page's candidate window and give titles a separate lookup.
   */
  pageLimit?: number;
};

function matchesAllTermsText(haystack: string, parsed: ParsedSearchQuery): boolean {
  const lower = haystack.toLowerCase();
  return (
    parsed.terms.every((term) => lower.includes(term.toLowerCase())) &&
    parsed.phrases.every((phrase) => lower.includes(phrase.toLowerCase()))
  );
}

function substringRanges(text: string, needle: string): SearchMatchRange[] {
  if (!needle) return [];
  const idx = text.toLowerCase().indexOf(needle.toLowerCase());
  return idx >= 0 ? [{ start: idx, end: idx + needle.length }] : [];
}

function prNumberTerm(parsed: ParsedSearchQuery): string | undefined {
  for (const pattern of [HASH_PR_TERM_RE, BARE_PR_TERM_RE]) {
    for (const term of parsed.terms) {
      const digits = pattern.exec(term)?.[1];
      if (digits) return digits;
    }
  }
}

/** Native rowid order lets FTS stop at the limit without collecting BM25
 * statistics across all postings of a high-frequency prefix. */
function probeFtsRowIds(
  all: SearchIndexAll,
  matchExpr: string,
  limit: number,
  filters: readonly string[],
  filterParams: ReadonlyArray<string | number>,
  unfilteredFastPath: boolean
): number[] {
  const rows = unfilteredFastPath
    ? all<{ id: number }>(
        `SELECT rowid AS id
         FROM docs_fts
         WHERE docs_fts MATCH ?
         ORDER BY rowid DESC
         LIMIT ${limit}`,
        [matchExpr]
      )
    : all<{ id: number }>(
        `SELECT d.id
         FROM docs_fts
         CROSS JOIN docs d ON d.id = docs_fts.rowid
         WHERE docs_fts MATCH ? AND ${filters.join(" AND ")}
         ORDER BY docs_fts.rowid DESC
         LIMIT ${limit}`,
        [matchExpr, ...filterParams]
      );
  return rows.map((row) => row.id);
}

/** Materialize `docs` payload rows for bounded integer PKs (`score = 0`). */
function fetchDocsByRowIds(
  all: SearchIndexAll,
  rowIds: readonly number[],
  kindFilter?: { placeholders: string; kinds: readonly SearchDocKind[] }
): FtsDocRow[] {
  if (rowIds.length === 0) return [];
  const out: FtsDocRow[] = [];
  const CHUNK_SIZE = 200;
  for (let i = 0; i < rowIds.length; i += CHUNK_SIZE) {
    const chunk = rowIds.slice(i, i + CHUNK_SIZE);
    const idPlaceholders = chunk.map(() => "?").join(", ");
    const sql = kindFilter
      ? `SELECT d.id, d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
                d.snippet_source, d.deep_link, d.updated_at,
                0.0 AS score
         FROM docs d
         WHERE d.id IN (${idPlaceholders}) AND d.kind IN (${kindFilter.placeholders})`
      : `SELECT d.id, d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
                d.snippet_source, d.deep_link, d.updated_at,
                0.0 AS score
         FROM docs d
         WHERE d.id IN (${idPlaceholders})`;
    const params: Array<string | number> = kindFilter ? [...chunk, ...kindFilter.kinds] : [...chunk];
    out.push(...all<FtsDocRow>(sql, params));
  }
  return out;
}

export const queryFtsCandidates = (
  all: SearchIndexAll,
  parsed: ParsedSearchQuery,
  kinds: SearchDocKind[],
  scope: FtsScope,
  options?: QueryFtsOptions
): { candidates: SearchCandidate[]; totals: Partial<Record<SearchDocKind, number>>; saturated?: boolean } => {
  const { laneId, sessionId, scopeChatSessionId, excludeSessionContent } = scope;
  const allowedFtsKinds = options?.ftsKindsOverride ?? FTS_KINDS;
  const matchExpr = buildFtsMatchExpression(parsed);
  const ftsKinds = kinds.filter((kind) => {
    if (!allowedFtsKinds.includes(kind)) return false;
    // Mirror live searchService.ts filter contracts for cached lane/file rows:
    // lane hits do not appear inside a lane- or session-scoped query, and file
    // hits have no timestamps. Only an explicit kind:file browses paths without terms.
    if ((kind === "lane" || kind === "artifact" || kind === "automation") && (laneId || sessionId)) return false;
    if (kind === "file" && ((!matchExpr && !parsed.kinds.includes("file")) || parsed.sinceIso || sessionId)) return false;
    return true;
  });
  if (ftsKinds.length === 0) return { candidates: [], totals: {} };

  const normalizedQuery = rankQueryText(parsed);
  const candidateLimit = Math.max(
    1,
    Math.min(FTS_CANDIDATE_LIMIT, Math.floor(options?.candidateLimit ?? FTS_CANDIDATE_LIMIT))
  );
  const includeExactTotals = options?.includeExactTotals !== false;

  const kindPlaceholders = ftsKinds.map(() => "?").join(", ");
  const filters: string[] = [`d.kind IN (${kindPlaceholders})`];
  const filterParams: Array<string | number> = [...ftsKinds];
  const nonKindFilters: string[] = [];
  const nonKindParams: Array<string | number> = [];
  if (laneId) {
    filters.push("d.lane_id = ?");
    filterParams.push(laneId);
    nonKindFilters.push("d.lane_id = ?");
    nonKindParams.push(laneId);
  }
  if (sessionId) {
    filters.push("(d.session_id = ? OR d.owner_session_id = ?)");
    filterParams.push(sessionId, sessionId);
    nonKindFilters.push("(d.session_id = ? OR d.owner_session_id = ?)");
    nonKindParams.push(sessionId, sessionId);
  }
  if (excludeSessionContent) {
    // Internal callers may explicitly request a metadata-only view.
    filters.push("d.kind NOT IN ('chat', 'terminal')");
  } else if (scopeChatSessionId) {
    // Internal callers may deliberately request a one-session view. Public
    // ADE RPC/search routes strip this optional filter so bound agents and
    // unbound shells receive the same project-backed chat results. Terminals
    // owned by the selected chat match via owner_session_id.
    filters.push(
      "(d.kind NOT IN ('chat', 'terminal') OR d.session_id = ? OR d.owner_session_id = ?)"
    );
    filterParams.push(scopeChatSessionId, scopeChatSessionId);
  }
  if (parsed.sinceIso) {
    filters.push("d.updated_at >= ?");
    filterParams.push(parsed.sinceIso);
    nonKindFilters.push("d.updated_at >= ?");
    nonKindParams.push(parsed.sinceIso);
  }

  if (!matchExpr) {
    const rows = all<DocRow>(
      `SELECT d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
              d.snippet_source, d.deep_link, d.updated_at
       FROM docs d
       WHERE ${filters.join(" AND ")}
       ORDER BY d.updated_at DESC, d.doc_id ASC
       LIMIT ${MATCH_ALL_LIMIT}`,
      filterParams
    );
    const totals: Partial<Record<SearchDocKind, number>> = {};
    const totalRows = all<{ kind: string; n: number }>(
      `SELECT d.kind, COUNT(*) AS n FROM docs d WHERE ${filters.join(" AND ")} GROUP BY d.kind`,
      filterParams
    );
    for (const row of totalRows) totals[row.kind as SearchDocKind] = row.n;
    return { candidates: rows.map((row) => docRowToCandidate(row, 0, normalizedQuery)), totals };
  }

  // CROSS JOIN pins docs_fts as the outer loop. With a plain JOIN, SQLite
  // 3.51 (the build ADE ships) drives the loop from docs_kind_idx and re-runs
  // the MATCH once per doc row; a one-letter prefix on a 16k-doc index then
  // ran for minutes on the brain's main thread and the watchdog killed it.
  //
  // Narrow the ORDER BY + LIMIT to `(id, score, updated_at, doc_id)` inside a
  // CTE and materialize the wide `docs` payload columns only for the surviving
  // <= candidateLimit rows, keeping the TEMP B-TREE small.
  //
  // Omit `snippet(docs_fts, ...)` from this ORDER BY query: SQLite evaluates
  // SELECT expressions before sorting + LIMIT, so computing snippets here ran
  // the FTS5 tokenizer on EVERY matching doc in the index instead of only the
  // final ranked page (`hydrateFtsSnippets`).
  const narrowCandidateSql = `WITH top AS (
       SELECT d.id, bm25(docs_fts) AS score, d.updated_at, d.doc_id
       FROM docs_fts
       CROSS JOIN docs d ON d.id = docs_fts.rowid
       WHERE docs_fts MATCH ? AND ${filters.join(" AND ")}
       ORDER BY score ASC, d.updated_at DESC, d.doc_id ASC
       LIMIT ${candidateLimit}
     )
     SELECT d.id, d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
            d.snippet_source, d.deep_link, d.updated_at,
            top.score
     FROM top
     JOIN docs d ON d.id = top.id
     ORDER BY top.score ASC, top.updated_at DESC, top.doc_id ASC`;

  const noRowFilters =
    !laneId &&
    !sessionId &&
    !scopeChatSessionId &&
    !excludeSessionContent &&
    !parsed.sinceIso;
  const coversAllReadOnlyKinds = READ_ONLY_INDEX_KINDS.every((kind) => ftsKinds.includes(kind));
  const useUnfilteredFtsFastPath =
    options?.allowUnfilteredFtsFastPath === true && noRowFilters && coversAllReadOnlyKinds;
  const kindFilterForPkFetch = useUnfilteredFtsFastPath
    ? { placeholders: kindPlaceholders, kinds: ftsKinds }
    : undefined;

  const pageLimit = options?.pageLimit ?? 0;
  const bounded = !includeExactTotals && pageLimit > 0;
  const probe = (expr: string, limit: number) =>
    probeFtsRowIds(all, expr, limit, filters, filterParams, useUnfilteredFtsFastPath);
  const readRows = (ids: number[]) => fetchDocsByRowIds(all, ids, kindFilterForPkFetch);
  const titleExpr = buildFtsMatchExpression(parsed, { column: "rank_title" });
  const readTitles = (expr: string) => {
    if (!bounded) return all<FtsDocRow>(narrowCandidateSql, [expr, ...filterParams]);
    const ids = probe(expr, TITLE_SCAN_LIMIT);
    if (ids.length === TITLE_SCAN_LIMIT) {
      // An old exact title can sit behind thousands of newer prefix matches.
      // Look up the complete phrase, retaining the same scope as the main scan.
      const phrase = buildFtsMatchExpression(
        { ...parsed, terms: [], phrases: [normalizedQuery] },
        { column: "rank_title" }
      );
      if (phrase) {
        const exact = all<{ id: number }>(
          `SELECT d.id FROM docs_fts CROSS JOIN docs d ON d.id = docs_fts.rowid
           WHERE docs_fts MATCH ? AND ${filters.join(" AND ")}
             AND d.rank_title = ? COLLATE NOCASE
           ORDER BY d.updated_at DESC, d.doc_id ASC LIMIT ?`,
          [phrase, ...filterParams, normalizedQuery, pageLimit]
        );
        return readRows([...new Set([...ids, ...exact.map((row) => row.id)])]);
      }
    }
    return readRows(ids);
  };

  // For short prefixes, skip the body probe only if we already have more
  // verified title-tier hits than can fit on this page.
  let titles: FtsDocRow[] | undefined;
  let titlesFillPage = false;
  if (bounded && titleExpr && parsed.terms.length === 1 && !parsed.phrases.length
      && normalizedQuery.length <= 2 && !prNumberTerm(parsed)) {
    titles = readTitles(titleExpr);
    let verified = 0;
    for (const row of titles) {
      const title = effectiveRankTitleForRow(row, normalizedQuery);
      if (!title || titleRankTier(title, normalizedQuery) <= RANK_TIER_BODY) continue;
      verified += 1;
      if (verified > pageLimit) {
        titlesFillPage = true;
        break;
      }
    }
  }

  const ids = bounded && !titlesFillPage ? probe(matchExpr, candidateLimit + 1) : null;
  let mainRows: FtsDocRow[];
  if (titlesFillPage) {
    mainRows = [];
  } else if (ids && (ids.length <= 1 || ids.length > candidateLimit)) {
    // A single candidate needs no scoring. For common terms, use a bounded
    // set of recently indexed rows and rank within tiers by recency.
    mainRows = readRows(ids.slice(0, candidateLimit));
  } else {
    // Preserve BM25 for sparse queries and for callers requesting exact totals.
    mainRows = useUnfilteredFtsFastPath
      ? all<FtsDocRow>(
          `WITH top AS (
             SELECT rowid AS id, bm25(docs_fts) AS score
             FROM docs_fts
             WHERE docs_fts MATCH ?
             ORDER BY score ASC, rowid ASC
             LIMIT ${candidateLimit}
           )
           SELECT d.id, d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
                  d.snippet_source, d.deep_link, d.updated_at, top.score
           FROM top JOIN docs d ON d.id = top.id
           WHERE d.kind IN (${kindPlaceholders})
           ORDER BY top.score ASC, d.updated_at DESC, d.doc_id ASC`,
          [matchExpr, ...ftsKinds]
        )
      : all<FtsDocRow>(narrowCandidateSql, [matchExpr, ...filterParams]);
  }
  const hitCandidateCap = titlesFillPage || (ids ? ids.length > candidateLimit : mainRows.length === candidateLimit);
  const rowsWithExpr = mainRows.map((row) => ({ row, expr: matchExpr }));
  const seenDocIds = hitCandidateCap ? new Set(mainRows.map((row) => row.doc_id)) : null;
  if (seenDocIds && titleExpr) {
    for (const row of titles ?? readTitles(titleExpr)) {
      if (seenDocIds.has(row.doc_id)) continue;
      seenDocIds.add(row.doc_id);
      rowsWithExpr.push({ row, expr: titleExpr });
    }
  }

  // PR docs store `rank_title = summary.title` (without `#<number>`), so on a
  // saturated query where a common PR number like `42` appears in >candidateLimit
  // chat/terminal docs, both the main cap and the `rank_title` union can miss PR
  // `#42`. Only run this bounded supplement when `hitCandidateCap` is true;
  // sparse `#digits` already returned every matching PR from FTS body.
  if (seenDocIds && ftsKinds.includes("pr") && !sessionId) {
    const digits = prNumberTerm(parsed);
    if (digits) {
      const prWhere = ["d.kind = 'pr'", "d.title LIKE ?", ...nonKindFilters].join(" AND ");
      const prRows = all<FtsDocRow>(
        `SELECT d.id, d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
                d.snippet_source, d.deep_link, d.updated_at,
                0.0 AS score
         FROM docs d
         WHERE ${prWhere}
         ORDER BY (d.title = ? OR d.title LIKE ?) DESC, d.updated_at DESC, d.doc_id ASC
         LIMIT ${PR_NUMBER_LOOKUP_LIMIT}`,
        [`#${digits}%`, ...nonKindParams, `#${digits}`, `#${digits} %`]
      );
      const hasExtraTerms = parsed.terms.length > 1 || parsed.phrases.length > 0;
      for (const row of prRows) {
        if (seenDocIds.has(row.doc_id)) continue;
        if (hasExtraTerms) {
          const prHaystack = `${row.title}\n${row.snippet_source ?? ""}`;
          if (!matchesAllTermsText(prHaystack, parsed)) continue;
        }
        seenDocIds.add(row.doc_id);
        rowsWithExpr.push({ row, expr: matchExpr });
      }
    }
  }

  const totals: Partial<Record<SearchDocKind, number>> = {};
  if (hitCandidateCap && includeExactTotals) {
    const totalRows = all<{ kind: string; n: number }>(
      `SELECT d.kind, COUNT(*) AS n
       FROM docs_fts
       CROSS JOIN docs d ON d.id = docs_fts.rowid
       WHERE docs_fts MATCH ? AND ${filters.join(" AND ")}
       GROUP BY d.kind`,
      [matchExpr, ...filterParams]
    );
    for (const row of totalRows) totals[row.kind as SearchDocKind] = row.n;
  }
  // When the candidate query did not hit candidateLimit (or exact totals were
  // opted out), `rowsWithExpr` provides the counts without a second scan.
  // When the title/PR unions ran, keep totals >= visible candidates per kind so
  // "show more" affordances never under-count.
  const candidateCountByKind = new Map<string, number>();
  for (const { row } of rowsWithExpr) {
    candidateCountByKind.set(row.kind, (candidateCountByKind.get(row.kind) ?? 0) + 1);
  }
  for (const [kind, count] of candidateCountByKind) {
    const key = kind as SearchDocKind;
    totals[key] = Math.max(totals[key] ?? 0, count);
  }
  const candidates = rowsWithExpr.map(({ row, expr }) =>
    docRowToCandidate(row, row.score, normalizedQuery, { rowId: row.id, matchExpr: expr })
  );
  return { candidates, totals, saturated: hitCandidateCap };
};

// ---------------------------------------------------------------------------
// Fingerprint-memoized read-only lane reader for cold projects (`ade.db`)
// ---------------------------------------------------------------------------

type ColdLaneRecord = {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  branchRef: string;
  createdAt: string;
};

type ColdLanesCacheEntry = {
  fingerprint: string;
  lanes: ColdLaneRecord[];
};

const coldLanesCache = new Map<string, ColdLanesCacheEntry>();

function sqliteFileFingerprint(dbPath: string): string | null {
  let main: fs.Stats;
  try {
    main = fs.statSync(dbPath);
  } catch {
    return null;
  }
  let wal: fs.Stats | null = null;
  try {
    wal = fs.statSync(`${dbPath}-wal`);
  } catch {
    // no active WAL
  }
  return `${main.mtimeMs}:${main.size}:${wal ? wal.mtimeMs : "-"}:${wal ? wal.size : "-"}`;
}

/**
 * Read active, non-archived lanes from a cold project's `ade.db` without
 * booting its runtime. Memoized by the WAL-safe `(ade.db, ade.db-wal)` stat
 * fingerprint so repeated Cmd+K keystrokes cost ~0.005 ms (zero SQLite opens).
 * Always closes the handle immediately (Windows-safe).
 *
 * Returns `null` when `ade.db` does not exist or cannot be read.
 */
function readColdProjectLanes(adeDbPath: string): ColdLaneRecord[] | null {
  const fingerprint = sqliteFileFingerprint(adeDbPath);
  if (!fingerprint) {
    coldLanesCache.delete(adeDbPath);
    return null;
  }
  const cached = coldLanesCache.get(adeDbPath);
  if (cached && cached.fingerprint === fingerprint) {
    coldLanesCache.delete(adeDbPath);
    coldLanesCache.set(adeDbPath, cached);
    return cached.lanes;
  }
  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(adeDbPath);
    db.exec("PRAGMA busy_timeout = 10");
    if (!hasTable(db, "lanes")) {
      const empty: ColdLaneRecord[] = [];
      rememberColdLanes(adeDbPath, fingerprint, empty);
      return empty;
    }
    const hasDescription = hasColumn(db, "lanes", "description");
    const hasLaneType = hasColumn(db, "lanes", "lane_type");
    const hasBranchRef = hasColumn(db, "lanes", "branch_ref");
    const hasStatus = hasColumn(db, "lanes", "status");
    const hasArchivedAt = hasColumn(db, "lanes", "archived_at");
    const hasCreatedAt = hasColumn(db, "lanes", "created_at");

    const whereParts: string[] = [];
    if (hasStatus) whereParts.push("coalesce(status, 'active') != 'archived'");
    if (hasArchivedAt) whereParts.push("archived_at is null");
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

    const rows = db
      .prepare(
        `SELECT id, name,
                ${hasDescription ? "description" : "null AS description"},
                ${hasLaneType ? "lane_type" : "'worktree' AS lane_type"},
                ${hasBranchRef ? "branch_ref" : "'' AS branch_ref"},
                ${hasCreatedAt ? "created_at" : "'' AS created_at"}
         FROM lanes
         ${whereClause}
         ORDER BY id ASC
         LIMIT ${COLD_LANES_LIMIT}`
      )
      .all() as Array<{
        id?: unknown;
        name?: unknown;
        description?: unknown;
        lane_type?: unknown;
        branch_ref?: unknown;
        created_at?: unknown;
      }>;

    const lanes: ColdLaneRecord[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id) continue;
      const name = typeof row.name === "string" ? row.name : row.id;
      const laneType = row.lane_type === "primary" ? "primary" : "worktree";
      lanes.push({
        id: row.id,
        name,
        displayName: laneDisplayName({ name, laneType }),
        description: typeof row.description === "string" ? row.description : null,
        branchRef: typeof row.branch_ref === "string" ? row.branch_ref : "",
        createdAt: typeof row.created_at === "string" ? row.created_at : "",
      });
    }
    rememberColdLanes(adeDbPath, fingerprint, lanes);
    return lanes;
  } catch {
    // Transient open/busy failure: do not cache so a later call can retry.
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function rememberColdLanes(adeDbPath: string, fingerprint: string, lanes: ColdLaneRecord[]): void {
  if (coldLanesCache.size >= COLD_LANES_CACHE_MAX) {
    const oldest = coldLanesCache.keys().next().value;
    if (oldest !== undefined) coldLanesCache.delete(oldest);
  }
  coldLanesCache.set(adeDbPath, { fingerprint, lanes });
}

function matchColdLaneCandidates(
  lanes: readonly ColdLaneRecord[],
  parsed: ParsedSearchQuery,
  matchAll: boolean
): SearchCandidate[] {
  const queryText = rankQueryText(parsed);
  const out: SearchCandidate[] = [];
  for (const lane of lanes) {
    const haystack = lane.displayName !== lane.name
      ? `${lane.name}\n${lane.displayName}\n${lane.description ?? ""}\n${lane.branchRef}`
      : `${lane.name}\n${lane.description ?? ""}\n${lane.branchRef}`;
    if (!matchAll && !matchesAllTermsText(haystack, parsed)) continue;
    if (parsed.sinceIso && lane.createdAt < parsed.sinceIso) continue;
    let deepLink: string;
    try {
      deepLink = buildDeeplink({ kind: "lane", laneId: lane.id }, { form: "ade" });
    } catch {
      deepLink = `${ADE_DEEPLINK_SCHEME}://lane/${encodeURIComponent(lane.id)}`;
    }
    const snippet = (lane.description || lane.branchRef).slice(0, 240);
    out.push({
      docId: `lane:${lane.id}`,
      kind: "lane",
      title: lane.name,
      rankTitle: lane.name,
      laneId: lane.id,
      laneName: lane.name,
      sessionId: null,
      deepLink,
      updatedAt: lane.createdAt,
      bm25: 0,
      snippet,
      matchRanges: substringRanges(snippet, queryText),
    });
  }
  return out;
}

function resolveLaneIdInColdLanes(lanes: readonly ColdLaneRecord[], requested: string): string | null {
  const needle = requested.toLowerCase();
  const match =
    lanes.find((lane) => lane.id === requested) ??
    lanes.find((lane) => lane.name.toLowerCase() === needle) ??
    lanes.find((lane) => lane.displayName.toLowerCase() === needle) ??
    lanes.find((lane) => lane.name.toLowerCase().includes(needle));
  return match?.id ?? null;
}

/**
 * Resolve a lane filter against one project's index, in the order the live
 * service resolves it against the lane list: an exact lane id, else an exact
 * lane name, else a lane name containing the value (case-insensitive for
 * names). When several lanes share a name or substring, the lowest lane id
 * wins. Returns null when no lane in this index matches.
 *
 * Uses the covering `docs_lane_idx` (`SELECT DISTINCT lane_id`) + one indexed
 * point lookup per distinct lane instead of `GROUP BY lane_id, lane_name`,
 * which avoids scanning all rows of `docs` (~129x faster on 10k-doc indexes).
 */
const resolveLaneIdInIndex = (
  all: SearchIndexAll,
  requested: string,
  adeDbPath?: string | null
): string | null => {
  if (all<{ found: number }>("SELECT 1 AS found FROM docs WHERE lane_id = ? LIMIT 1", [requested]).length > 0) {
    return requested;
  }
  const distinctLaneIds = all<{ lane_id: string }>(
    "SELECT DISTINCT lane_id FROM docs WHERE lane_id IS NOT NULL ORDER BY lane_id ASC"
  );
  const needle = requested.toLowerCase();
  let partialMatch: string | null = null;
  for (const { lane_id } of distinctLaneIds) {
    const nameRow = all<{ lane_name: string }>(
      "SELECT lane_name FROM docs WHERE lane_id = ? AND lane_name IS NOT NULL LIMIT 1",
      [lane_id]
    )[0];
    if (!nameRow?.lane_name) continue;
    const lowerName = nameRow.lane_name.toLowerCase();
    if (lowerName === needle) return lane_id;
    if (partialMatch === null && lowerName.includes(needle)) partialMatch = lane_id;
  }
  if (partialMatch) return partialMatch;
  if (adeDbPath) {
    const coldLanes = readColdProjectLanes(adeDbPath);
    if (coldLanes && coldLanes.length > 0) {
      const fromAdeDb = resolveLaneIdInColdLanes(coldLanes, requested);
      if (fromAdeDb) return fromAdeDb;
    }
  }
  return null;
};

export type SearchIndexReadOnlyResult =
  | {
      status: "answered";
      results: SearchResultItem[];
      totalByKind: Partial<Record<SearchDocKind, number>>;
      /** More ranked hits exist than `limit` returned. */
      truncated: boolean;
    }
  /** The project has no index yet, so it has no indexed hits. */
  | { status: "missing" }
  /** The index exists but this build cannot read it; the owning runtime must rebuild it. */
  | { status: "unusable" }
  /** The index opened but the query failed (a writer held it past the busy timeout). */
  | { status: "busy" };

function candidateToResultItem(candidate: SearchCandidate): SearchResultItem {
  return {
    kind: candidate.kind,
    id: candidate.docId,
    title: candidate.title,
    snippet: candidate.snippet,
    matchRanges: candidate.matchRanges,
    laneId: candidate.laneId,
    laneName: candidate.laneName,
    sessionId: candidate.sessionId,
    deepLink: candidate.deepLink,
    updatedAt: candidate.updatedAt
  };
}

/**
 * Answer a query from a project's index file, without that project's runtime.
 *
 * Only the caller's project and projects whose runtime is already loaded are
 * searched through their runtime (or, in all-projects mode, only already-booted
 * projects). Every other project is answered here, because loading a runtime
 * per project would stall the brain's event loop when a machine has many
 * projects. Reads indexed kinds (`chat`, `terminal`, `pr`, `commit`, `branch`,
 * plus cached `lane` and `file` docs when indexed) directly from `search-index.db`,
 * and supplements `lane` coverage from a fingerprint-memoized read-only view of
 * `<adeDir>/ade.db` when lanes are not yet indexed in `search-index.db`.
 */
export function querySearchIndexReadOnly(args: {
  cacheDir: string;
  /** Optional explicit path to `<adeDir>/ade.db`; derived from `cacheDir` when omitted. */
  adeDbPath?: string | null;
  query: string;
  kinds?: SearchQueryArgs["kinds"];
  laneId?: string | null;
  limit: number;
  now?: Date;
  /** Optional FTS candidate cap (defaults to `min(400, max(80, limit * 2))`). */
  candidateLimit?: number;
  /** Set false to skip the secondary GROUP BY count scan on capped queries. */
  includeExactTotals?: boolean;
}): SearchIndexReadOnlyResult {
  const answered = (
    results: SearchResultItem[],
    totalByKind: Partial<Record<SearchDocKind, number>>,
    truncated: boolean
  ): SearchIndexReadOnlyResult => ({ status: "answered", results, totalByKind, truncated });

  // Parse and validate BEFORE opening any SQLite file on disk so invalid
  // filters or live-only kind queries cost zero disk/SQLite I/O.
  const parsed = parseSearchQuery(args.query, { now: args.now ?? new Date() });
  if (parsed.invalidFilters.length > 0) return answered([], {}, false);
  const kinds = effectiveSearchKinds({ query: args.query, kinds: args.kinds }, parsed);
  const coldKinds = kinds.filter((kind) => READ_ONLY_INDEX_KINDS.includes(kind));
  if (coldKinds.length === 0) return answered([], {}, false);

  const limit = Math.max(1, Math.floor(args.limit));
  const requestedLane = args.laneId?.trim() || parsed.lane || null;
  const matchAll = isMatchAllQuery(parsed);
  const wantsColdLanes = coldKinds.includes("lane") && !requestedLane && !parsed.sessionId;
  const adeDbPath = args.adeDbPath ?? path.join(path.dirname(args.cacheDir), "ade.db");

  // Fast path: when only `lane` is requested and `ade.db` is present, answer
  // straight from the fingerprint-memoized lane cache without opening `search-index.db`.
  if (wantsColdLanes && coldKinds.length === 1) {
    const coldLanes = readColdProjectLanes(adeDbPath);
    if (coldLanes !== null) {
      const laneCandidates = matchColdLaneCandidates(coldLanes, parsed, matchAll);
      const ranked = rankCandidates(laneCandidates, parsed);
      const page = ranked.slice(0, limit);
      const totals: Partial<Record<SearchDocKind, number>> = laneCandidates.length > 0
        ? { lane: laneCandidates.length }
        : {};
      return answered(page.map(candidateToResultItem), totals, ranked.length > limit);
    }
  }

  const opened = openSearchIndexDbReadOnly(args.cacheDir);
  if (opened.status === "missing") {
    if (wantsColdLanes) {
      const coldLanes = readColdProjectLanes(adeDbPath);
      if (coldLanes && coldLanes.length > 0) {
        const laneCandidates = matchColdLaneCandidates(coldLanes, parsed, matchAll);
        if (laneCandidates.length > 0) {
          const ranked = rankCandidates(laneCandidates, parsed);
          const page = ranked.slice(0, limit);
          return answered(
            page.map(candidateToResultItem),
            { lane: laneCandidates.length },
            ranked.length > limit
          );
        }
      }
    }
    return { status: "missing" };
  }
  if (opened.status === "unusable") return { status: "unusable" };

  const index = opened.index;
  try {
    const all: SearchIndexAll = <T,>(sql: string, params: Array<string | number | null> = []) =>
      index.prepare(sql).all(...params) as T[];
    const coldCandidateLimit = args.candidateLimit ?? Math.min(
      FTS_CANDIDATE_LIMIT,
      Math.max(COLD_FTS_CANDIDATE_LIMIT_MIN, limit * 2)
    );
    // Keep candidate selection and deferred snippet hydration on one read
    // snapshot so concurrent writes in the owning runtime cannot skew a hit's
    // title/metadata against its hydrated body.
    index.db.exec("BEGIN");
    let txOpen = true;
    try {
      const laneId = requestedLane ? resolveLaneIdInIndex(all, requestedLane, adeDbPath) : null;
      // A lane this index does not know has no hits here, as in the live service.
      if (requestedLane && !laneId) {
        index.db.exec("COMMIT");
        txOpen = false;
        return answered([], {}, false);
      }
      const { candidates, totals, saturated } = queryFtsCandidates(
        all,
        parsed,
        coldKinds,
        {
          laneId,
          sessionId: parsed.sessionId,
          scopeChatSessionId: null,
          excludeSessionContent: false,
        },
        {
          ftsKindsOverride: READ_ONLY_INDEX_KINDS,
          candidateLimit: coldCandidateLimit,
          includeExactTotals: args.includeExactTotals,
          allowUnfilteredFtsFastPath: true,
          pageLimit: limit,
        }
      );

      if (wantsColdLanes) {
        const hasIndexedLaneSnapshot = all<{ found: number }>(
          "SELECT 1 AS found FROM sources WHERE source_id = 'lanes:snapshot' LIMIT 1"
        ).length > 0;
        if (!hasIndexedLaneSnapshot) {
          const coldLanes = readColdProjectLanes(adeDbPath);
          if (coldLanes && coldLanes.length > 0) {
            const seenIds = new Set(candidates.map((candidate) => candidate.docId));
            let added = 0;
            for (const laneCandidate of matchColdLaneCandidates(coldLanes, parsed, matchAll)) {
              if (seenIds.has(laneCandidate.docId)) continue;
              seenIds.add(laneCandidate.docId);
              candidates.push(laneCandidate);
              added += 1;
            }
            if (added > 0) totals.lane = (totals.lane ?? 0) + added;
          }
        }
      }

      const ranked = rankCandidates(candidates, parsed);
      const page = ranked.slice(0, limit);
      hydrateFtsSnippets(all, page, parsed);
      index.db.exec("COMMIT");
      txOpen = false;
      return answered(
        page.map(candidateToResultItem),
        totals,
        ranked.length > limit || Boolean(saturated)
      );
    } finally {
      if (txOpen) {
        try { index.db.exec("ROLLBACK"); } catch { /* closing immediately in outer finally */ }
      }
    }
  } catch {
    // The index opened with this build's schema, so a failed read is most
    // likely its own runtime writing to it: worth another try, not a rebuild.
    return { status: "busy" };
  } finally {
    index.close();
  }
}

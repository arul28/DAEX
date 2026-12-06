import type {
  SearchDocKind,
  SearchMatchRange,
  SearchQueryArgs,
  SearchResultItem
} from "../../../shared/types/search";
import { SEARCH_DOC_KINDS, isSearchDocKind } from "../../../shared/types/search";
import { openSearchIndexDbReadOnly } from "./searchIndexDb";
import {
  buildFtsMatchExpression,
  parseSearchQuery,
  type ParsedSearchQuery
} from "./searchQueryParser";
import {
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  extractSnippetRanges,
  rankCandidates
} from "./searchRanking";

/**
 * The read side of the search index: one SQL owner for the FTS candidate
 * query, shared by the live service (its own read-write handle) and by
 * `querySearchIndexReadOnly`, which answers for a project whose runtime is not
 * loaded by reading its index file directly.
 */

const FTS_KINDS: readonly SearchDocKind[] = ["chat", "terminal", "pr", "commit", "branch"];

const FTS_CANDIDATE_LIMIT = 400;
const MATCH_ALL_LIMIT = 200;

/** Runs one read against an open index; the caller owns the handle. */
export type SearchIndexAll = <T>(sql: string, params?: Array<string | number | null>) => T[];

type DocRow = {
  id?: number;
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
  /** Internal FTS rowid for deferred snippet hydration after ranking + paging. */
  ftsRowId?: number;
  /** Internal FTS MATCH expression used when a stemmed hit needs SQLite snippet() fallback. */
  ftsMatchExpr?: string;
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

const docRowToCandidate = (
  row: DocRow,
  bm25: number,
  marked: string | null,
  ftsMeta?: { rowId: number; matchExpr: string }
): SearchCandidate => {
  const fromMarked = marked ? extractSnippetRanges(marked) : null;
  const snippet = fromMarked?.snippet?.trim()
    ? fromMarked.snippet
    : (row.snippet_source ?? "").slice(0, 240);
  return {
    docId: row.doc_id,
    kind: row.kind as SearchDocKind,
    title: row.title,
    rankTitle: row.rank_title ?? "",
    laneId: row.lane_id,
    laneName: row.lane_name,
    sessionId: row.session_id,
    deepLink: row.deep_link,
    updatedAt: row.updated_at,
    bm25,
    snippet,
    matchRanges: fromMarked?.snippet?.trim() ? fromMarked.matchRanges : [],
    ...(ftsMeta ? { ftsRowId: ftsMeta.rowId, ftsMatchExpr: ftsMeta.matchExpr } : {})
  };
};

const SNIPPET_WINDOW_TOKENS = 14;
const SNIPPET_MAX_CHARS = 180;
const TOKEN_CHAR_RE = /[\p{L}\p{N}_]/u;
const SPACE_CHAR_RE = /\s/;

type SnippetNeedle = { text: string; isPhrase: boolean };

function isTokenCharAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code === 95) {
    return true;
  }
  if (code < 128) return false;
  return TOKEN_CHAR_RE.test(text[index] ?? "");
}

function isSpaceCharAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || code === 9 || code === 10 || code === 13) return true;
  if (code < 128) return false;
  return SPACE_CHAR_RE.test(text[index] ?? "");
}

function buildSnippetNeedles(parsed: ParsedSearchQuery): SnippetNeedle[] {
  const needles: SnippetNeedle[] = [];
  for (const phrase of parsed.phrases) {
    const norm = phrase.trim().toLowerCase();
    if (norm) needles.push({ text: norm, isPhrase: true });
  }
  for (const term of parsed.terms) {
    const norm = term.trim().toLowerCase();
    if (norm) needles.push({ text: norm, isPhrase: false });
  }
  return needles;
}

/**
 * Fast JS snippet + match-range extraction over an FTS document body, matching
 * SQLite's `snippet(docs_fts, 1, ..., '…', 14)` windowing without calling
 * FTS5's tokenizer on every row during `ORDER BY`. Returns `null` when a
 * porter-stemmed or folded term has no literal/prefix hit in `body`, so the
 * caller can fall back to SQLite's `snippet()` for that row only.
 */
function buildBodySnippetFromText(
  body: string,
  needles: readonly SnippetNeedle[]
): { snippet: string; matchRanges: SearchMatchRange[] } | null {
  if (!body || needles.length === 0) return null;

  const lower = body.toLowerCase();
  let firstHitStart = -1;
  let firstHitEnd = -1;

  for (let n = 0; n < needles.length; n += 1) {
    const needle = needles[n]!;
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(needle.text, from);
      if (idx === -1) break;
      const beforeOk = idx === 0 || !isTokenCharAt(lower, idx - 1);
      const end = idx + needle.text.length;
      const afterOk = !needle.isPhrase || end >= lower.length || !isTokenCharAt(lower, end);
      if (beforeOk && afterOk) {
        if (firstHitStart === -1 || idx < firstHitStart) {
          firstHitStart = idx;
          firstHitEnd = end;
        }
        break;
      }
      from = idx + 1;
    }
  }

  if (firstHitStart === -1) return null;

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

  // Collect all non-overlapping highlighted spans in the window.
  const ranges: SearchMatchRange[] = [];
  const maxEnd = snippet.length - suffix.length;
  for (let n = 0; n < needles.length; n += 1) {
    const needle = needles[n]!;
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
 * candidates. Fetches raw `body` via an O(log N) `docs_fts` rowid lookup,
 * extracts snippets in JS, and falls back to SQLite's `snippet()` only for
 * rows whose stemmed/folded tokens did not match literally in `body`.
 */
export function hydrateFtsSnippets<T extends SearchCandidate>(
  all: SearchIndexAll,
  candidates: T[],
  parsed: ParsedSearchQuery
): void {
  const pending = candidates.filter((c) => c.ftsRowId != null && c.ftsMatchExpr != null);
  if (pending.length === 0) return;

  const byRowId = new Map<number, T[]>();
  for (const candidate of pending) {
    const id = candidate.ftsRowId!;
    const bucket = byRowId.get(id);
    if (bucket) bucket.push(candidate);
    else byRowId.set(id, [candidate]);
  }
  const uniqueIds = Array.from(byRowId.keys());
  const bodyById = new Map<number, string>();
  const CHUNK_SIZE = 200;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = all<{ id: number; body: string | null }>(
      `SELECT rowid AS id, body FROM docs_fts WHERE rowid IN (${placeholders})`,
      chunk
    );
    for (const row of rows) {
      if (typeof row.body === "string") bodyById.set(row.id, row.body);
    }
  }

  const needles = buildSnippetNeedles(parsed);
  const fallbackByExpr = new Map<string, number[]>();
  for (const [id, group] of byRowId) {
    const body = bodyById.get(id);
    const built = body ? buildBodySnippetFromText(body, needles) : null;
    if (built) {
      for (const candidate of group) {
        candidate.snippet = built.snippet;
        candidate.matchRanges = built.matchRanges;
      }
    } else if (body && body.trim()) {
      const expr = group[0]!.ftsMatchExpr!;
      const ids = fallbackByExpr.get(expr);
      if (ids) ids.push(id);
      else fallbackByExpr.set(expr, [id]);
    }
  }

  // Stemmed / folded fallback: use SQLite's FTS5 snippet() only for the rare
  // rows where the query matched via porter stemming rather than literal prefix.
  for (const [expr, ids] of fallbackByExpr) {
    for (const id of ids) {
      const rows = all<{ marked: string | null }>(
        `SELECT snippet(docs_fts, 1, '${SNIPPET_MARK_START}', '${SNIPPET_MARK_END}', '…', ${SNIPPET_WINDOW_TOKENS}) AS marked
         FROM docs_fts
         WHERE docs_fts MATCH ? AND rowid = ?`,
        [expr, id]
      );
      const marked = rows[0]?.marked ?? null;
      if (!marked) continue;
      const fromMarked = extractSnippetRanges(marked);
      if (!fromMarked.snippet.trim()) continue;
      for (const candidate of byRowId.get(id) ?? []) {
        candidate.snippet = fromMarked.snippet;
        candidate.matchRanges = fromMarked.matchRanges;
      }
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

export const queryFtsCandidates = (
  all: SearchIndexAll,
  parsed: ParsedSearchQuery,
  kinds: SearchDocKind[],
  scope: FtsScope,
  options?: { deferSnippets?: boolean }
): { candidates: SearchCandidate[]; totals: Partial<Record<SearchDocKind, number>> } => {
  const { laneId, sessionId, scopeChatSessionId, excludeSessionContent } = scope;
  const ftsKinds = kinds.filter((kind) => FTS_KINDS.includes(kind));
  if (ftsKinds.length === 0) return { candidates: [], totals: {} };

  const kindPlaceholders = ftsKinds.map(() => "?").join(", ");
  const filters: string[] = [`d.kind IN (${kindPlaceholders})`];
  const filterParams: Array<string | number> = [...ftsKinds];
  if (laneId) {
    filters.push("d.lane_id = ?");
    filterParams.push(laneId);
  }
  if (sessionId) {
    filters.push("(d.session_id = ? OR d.owner_session_id = ?)");
    filterParams.push(sessionId, sessionId);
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
  }

  const matchExpr = buildFtsMatchExpression(parsed);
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
    return { candidates: rows.map((row) => docRowToCandidate(row, 0, null)), totals };
  }

  // CROSS JOIN pins docs_fts as the outer loop. With a plain JOIN, SQLite
  // 3.51 (the build ADE ships) drives the loop from docs_kind_idx and re-runs
  // the MATCH once per doc row; a one-letter prefix on a 16k-doc index then
  // ran for minutes on the brain's main thread and the watchdog killed it.
  //
  // Omit `snippet(docs_fts, ...)` from this ORDER BY query: SQLite evaluates
  // SELECT expressions before sorting + LIMIT, so computing snippets here ran
  // the FTS5 tokenizer on EVERY matching doc in the index instead of only the
  // final ranked page (`hydrateFtsSnippets`).
  const candidateSql = `SELECT d.id, d.doc_id, d.kind, d.lane_id, d.lane_name, d.session_id, d.title, d.rank_title,
            d.snippet_source, d.deep_link, d.updated_at,
            bm25(docs_fts) AS score
     FROM docs_fts
     CROSS JOIN docs d ON d.id = docs_fts.rowid
     WHERE docs_fts MATCH ? AND ${filters.join(" AND ")}
     ORDER BY score ASC, d.updated_at DESC, d.doc_id ASC
     LIMIT ${FTS_CANDIDATE_LIMIT}`;
  const mainRows = all<DocRow & { id: number; score: number }>(candidateSql, [
    matchExpr,
    ...filterParams
  ]);
  const hitCandidateCap = mainRows.length === FTS_CANDIDATE_LIMIT;
  const rowsWithExpr: Array<{ row: DocRow & { id: number; score: number }; expr: string }> = mainRows.map(
    (row) => ({ row, expr: matchExpr })
  );
  // The candidate window above is capped in bm25 order, so on very
  // high-frequency terms a strong TITLE match could fall outside it and
  // never reach the title-tier promotion. Union in a title-scoped candidate
  // set so the specified ranking (exact title > prefix > substring > body)
  // holds regardless of body-match volume.
  if (hitCandidateCap) {
    const titleExpr = buildFtsMatchExpression(parsed, { column: "rank_title" });
    if (titleExpr) {
      const seenDocIds = new Set(mainRows.map((row) => row.doc_id));
      for (const row of all<DocRow & { id: number; score: number }>(candidateSql, [
        titleExpr,
        ...filterParams
      ])) {
        if (!seenDocIds.has(row.doc_id)) {
          seenDocIds.add(row.doc_id);
          rowsWithExpr.push({ row, expr: titleExpr });
        }
      }
    }
  }
  const totals: Partial<Record<SearchDocKind, number>> = {};
  if (hitCandidateCap) {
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
  // When the candidate query did not hit FTS_CANDIDATE_LIMIT, `rowsWithExpr`
  // already holds every matching row, so per-kind totals need no second scan.
  // When the title-union ran, keep totals >= visible candidates per kind so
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
    docRowToCandidate(row, row.score, null, { rowId: row.id, matchExpr: expr })
  );
  if (!options?.deferSnippets) {
    hydrateFtsSnippets(all, candidates, parsed);
  }
  return { candidates, totals };
};

/**
 * Resolve a lane filter against one project's index, in the order the live
 * service resolves it against the lane list: an exact lane id, else an exact
 * lane name, else a lane name containing the value (case-insensitive for
 * names). When several lanes share a name or substring, the lowest lane id
 * wins. Returns null when no lane in this index matches.
 */
const resolveLaneIdInIndex = (all: SearchIndexAll, requested: string): string | null => {
  if (all<{ found: number }>("SELECT 1 AS found FROM docs WHERE lane_id = ? LIMIT 1", [requested]).length > 0) {
    return requested;
  }
  const namedLanes = all<{ lane_id: string; lane_name: string }>(
    `SELECT lane_id, lane_name FROM docs
     WHERE lane_id IS NOT NULL AND lane_name IS NOT NULL
     GROUP BY lane_id, lane_name
     ORDER BY lane_id ASC, lane_name ASC`
  );
  const needle = requested.toLowerCase();
  const match =
    namedLanes.find((lane) => lane.lane_name.toLowerCase() === needle) ??
    namedLanes.find((lane) => lane.lane_name.toLowerCase().includes(needle));
  return match?.lane_id ?? null;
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

/**
 * Answer a query from a project's index file, without that project's runtime.
 *
 * Only the caller's project and projects whose runtime is already loaded are
 * searched through their runtime. Every other project is answered here,
 * because loading a runtime per project would stall the brain's event loop
 * when a machine has many projects. The index is a plain SQLite file, so the indexed kinds are
 * read from it directly. Kinds a runtime resolves live (lanes, files,
 * artifacts, Linear) are not in the file and are not answered here.
 */
export function querySearchIndexReadOnly(args: {
  cacheDir: string;
  query: string;
  kinds?: SearchQueryArgs["kinds"];
  laneId?: string | null;
  limit: number;
  now?: Date;
}): SearchIndexReadOnlyResult {
  const opened = openSearchIndexDbReadOnly(args.cacheDir);
  if (opened.status === "missing") return { status: "missing" };
  if (opened.status === "unusable") return { status: "unusable" };
  const index = opened.index;
  try {
    const parsed = parseSearchQuery(args.query, { now: args.now ?? new Date() });
    const answered = (
      results: SearchResultItem[],
      totalByKind: Partial<Record<SearchDocKind, number>>,
      truncated: boolean
    ): SearchIndexReadOnlyResult => ({ status: "answered", results, totalByKind, truncated });
    if (parsed.invalidFilters.length > 0) return answered([], {}, false);
    const kinds = effectiveSearchKinds({ query: args.query, kinds: args.kinds }, parsed);
    const all: SearchIndexAll = <T,>(sql: string, params: Array<string | number | null> = []) =>
      index.db.prepare(sql).all(...params) as T[];
    const requestedLane = args.laneId?.trim() || parsed.lane || null;
    const laneId = requestedLane ? resolveLaneIdInIndex(all, requestedLane) : null;
    // A lane this index does not know has no hits here, as in the live service.
    if (requestedLane && !laneId) return answered([], {}, false);
    const { candidates, totals } = queryFtsCandidates(all, parsed, kinds, {
      laneId,
      sessionId: parsed.sessionId,
      scopeChatSessionId: null,
      excludeSessionContent: false,
    }, { deferSnippets: true });
    const ranked = rankCandidates(candidates, parsed);
    const limit = Math.max(1, Math.floor(args.limit));
    const page = ranked.slice(0, limit);
    hydrateFtsSnippets(all, page, parsed);
    return answered(
      page.map((candidate) => ({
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
      })),
      totals,
      ranked.length > limit
    );
  } catch {
    // The index opened with this build's schema, so a failed read is most
    // likely its own runtime writing to it: worth another try, not a rebuild.
    return { status: "busy" };
  } finally {
    index.close();
  }
}

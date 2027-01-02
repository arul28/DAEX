import { hydrateFtsSnippets } from "./searchSnippets";
import { matchColdLaneCandidates, readColdProjectLanes, resolveSearchLane } from "./searchLanes";
import path from "node:path";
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
  isMatchAllQuery,
  parseSearchQuery,
  type ParsedSearchQuery
} from "./searchQueryParser";
import {
  RANK_TIER_BODY,
  matchesAllTerms,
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
const RECENT_PER_MUTABLE_KIND = 2;
const PROJECT_RESULT_LIMIT = 200;
const PR_NUMBER_LOOKUP_LIMIT = 50;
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

/** The scope filters a caller applies on top of the query itself. */
export type FtsScope = {
  /** A lane id, already resolved; null for every lane. */
  laneId: string | null;
  sessionId: string | null;
  /** Archived owners may still have active attached terminals. */
  sessionArchived?: boolean;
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
};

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
  const includeExactTotals = options?.includeExactTotals !== false;
  // A cursor expands the hydrated prefix. Keep the ranked candidate set
  // fixed across those pages, including the cutoff for title-only probes.
  const defaultLimit = includeExactTotals ? FTS_CANDIDATE_LIMIT : PROJECT_RESULT_LIMIT;
  const candidateLimit = Math.max(1, Math.min(FTS_CANDIDATE_LIMIT, Math.floor(options?.candidateLimit ?? defaultLimit)));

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
    const sessionFilter = scope.sessionArchived
      ? "(d.owner_session_id = ? AND d.session_id IS NOT ?)"
      : "(d.session_id = ? OR d.owner_session_id = ?)";
    filters.push(sessionFilter);
    filterParams.push(sessionId, sessionId);
    nonKindFilters.push(sessionFilter);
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
       LIMIT ${PROJECT_RESULT_LIMIT}`,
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

  const bounded = !includeExactTotals;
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
          [phrase, ...filterParams, normalizedQuery, candidateLimit]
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
      if (verified > candidateLimit) {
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
    // Session and PR updates keep their old rowids. Supplement a full probe
    // from docs_kind_idx (kind, updated_at), without sorting all postings or
    // re-running a broad prefix MATCH for every document in the index.
    const selected = new Set(ids.slice(0, candidateLimit));
    if (ids.length > candidateLimit) {
      const recent: number[] = [];
      for (const kind of ["chat", "terminal", "pr"] as const) {
        if (!ftsKinds.includes(kind)) continue;
        const newest = all<{ id: number }>(
          `SELECT id FROM docs WHERE kind = ? ORDER BY updated_at DESC LIMIT ${RECENT_PER_MUTABLE_KIND}`,
          [kind]
        );
        for (const row of newest) if (!selected.has(row.id)) recent.push(row.id);
      }
      if (recent.length) {
        const hits = all<{ id: number }>(
          `SELECT d.id FROM docs_fts CROSS JOIN docs d ON d.id = docs_fts.rowid
           WHERE docs_fts.rowid IN (${recent.map(() => "?").join(", ")})
             AND docs_fts MATCH ? AND ${filters.join(" AND ")}`,
          [...recent, matchExpr, ...filterParams]
        );
        for (const row of hits) selected.add(row.id);
      }
    }
    mainRows = readRows([...selected]);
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
          if (!matchesAllTerms(prHaystack, parsed)) continue;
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
  if (adeDbPath) {
    const coldLanes = readColdProjectLanes(adeDbPath);
    if (coldLanes?.lanes.length) {
      const fromAdeDb = resolveSearchLane(coldLanes.lanes, requested);
      if (fromAdeDb) return fromAdeDb;
    }
  }
  return partialMatch;
};

export type SearchIndexReadOnlyResult =
  | {
      status: "answered";
      results: SearchResultItem[];
      totalByKind: Partial<Record<SearchDocKind, number>>;
      /** A candidate scan or the ranked page was capped. */
      truncated: boolean;
    }
  /** The project has no index yet, so it has no indexed hits. */
  | { status: "missing" }
  /** The index exists but this build cannot read it; the owning runtime must rebuild it. */
  | { status: "unusable" }
  /** The index opened but the query failed (a writer held it past the busy timeout). */
  | { status: "busy" };

export function candidateToResultItem(candidate: SearchCandidate & { tier: number }, includeTier: boolean): SearchResultItem {
  return {
    kind: candidate.kind,
    id: candidate.docId,
    title: candidate.title,
    ...(includeTier ? { rankTier: candidate.tier } : {}),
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
  /** Optional FTS candidate cap. Desktop queries use a fixed window across cursor pages. */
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

  const toResult = (candidate: SearchCandidate & { tier: number }) =>
    candidateToResultItem(candidate, args.includeExactTotals === false);
  // Carry the raw read cap even if the only matching lane was beyond it.
  const coldLanes = wantsColdLanes ? readColdProjectLanes(adeDbPath) : null;
  const laneCandidates = coldLanes ? matchColdLaneCandidates(coldLanes.lanes, parsed, matchAll) : [];
  const lanePage = () => answered(
    rankCandidates(laneCandidates, parsed).slice(0, limit).map(toResult),
    laneCandidates.length ? { lane: laneCandidates.length } : {},
    !!coldLanes?.truncated || laneCandidates.length > limit
  );
  if (coldLanes && coldKinds.length === 1) return lanePage();

  const opened = openSearchIndexDbReadOnly(args.cacheDir);
  if (opened.status === "missing") {
    if (laneCandidates.length || coldLanes?.truncated) return lanePage();
    return { status: "missing" };
  }
  if (opened.status === "unusable") return { status: "unusable" };

  const index = opened.index;
  try {
    const all: SearchIndexAll = <T,>(sql: string, params: Array<string | number | null> = []) =>
      index.prepare(sql).all(...params) as T[];
    const coldCandidateLimit = args.includeExactTotals === false
      ? PROJECT_RESULT_LIMIT
      : Math.min(FTS_CANDIDATE_LIMIT, Math.max(COLD_FTS_CANDIDATE_LIMIT_MIN, limit * 2));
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
          candidateLimit: args.candidateLimit ?? coldCandidateLimit,
          includeExactTotals: args.includeExactTotals,
          allowUnfilteredFtsFastPath: true,
        }
      );

      if (laneCandidates.length) {
        candidates.push(...laneCandidates);
        totals.lane = laneCandidates.length;
      }

      const ranked = rankCandidates(candidates, parsed);
      const page = ranked.slice(0, limit);
      hydrateFtsSnippets(all, page, parsed);
      index.db.exec("COMMIT");
      txOpen = false;
      return answered(
        page.map(toResult),
        totals,
        ranked.length > limit || Boolean(saturated) || !!coldLanes?.truncated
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

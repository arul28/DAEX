import { RANK_TIER_BODY, searchResultTier, titleRankTier } from "../../../shared/searchTitleRank";
export * from "../../../shared/searchTitleRank";
import type { SearchMatchRange } from "../../../shared/types/search";
import type { ParsedSearchQuery } from "./searchQueryParser";

/**
 * Deterministic ranking, exactly specifiable:
 *   exact-title match > whole word > title prefix > title substring > FTS5 BM25 body match.
 * Ties break by updatedAt desc, then docId asc. No fuzzy scoring: the same
 * query over the same corpus always produces the same ordering.
 */

export type RankableCandidate = {
  docId: string;
  kind?: string;
  title?: string;
  /**
   * Title used for the ranking tiers. Session/PR/commit/branch docs carry
   * their real title here; message/chunk docs carry "" so they rank body-only
   * and a chat's every message does not inherit its session-title rank.
   */
  rankTitle: string;
  updatedAt: string;
  /** SQLite bm25() output: lower = more relevant. 0 for non-FTS candidates. */
  bm25: number;
};

/** Normalized query text used for the title tiers: terms + phrases joined. */
export function rankQueryText(parsed: ParsedSearchQuery): string {
  return [...parsed.terms, ...parsed.phrases].join(" ").trim().toLowerCase();
}

export function matchesAllTerms(haystack: string, parsed: ParsedSearchQuery): boolean {
  const lower = haystack.toLowerCase();
  return (
    parsed.terms.every((term) => lower.includes(term.toLowerCase())) &&
    parsed.phrases.every((phrase) => lower.includes(phrase.toLowerCase()))
  );
}

export function substringRanges(text: string, needle: string): SearchMatchRange[] {
  if (!needle) return [];
  const folded = text.toLowerCase();
  const term = needle.toLowerCase();
  // Case folding can expand a character. Never apply shifted offsets to the original.
  if (folded.length !== text.length || term.length !== needle.length) return [];
  const idx = folded.indexOf(term);
  return idx >= 0 ? [{ start: idx, end: idx + needle.length }] : [];
}

export function compareRanked(
  a: RankableCandidate & { tier: number },
  b: RankableCandidate & { tier: number }
): number {
  if (a.tier !== b.tier) return b.tier - a.tier;
  if (a.tier === RANK_TIER_BODY && a.bm25 !== b.bm25) return a.bm25 - b.bm25;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  return a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0;
}

/**
 * The production ranking pass: tier every candidate by its rankTitle (empty
 * rankTitle = body tier), then apply the deterministic comparator. This is
 * the exact ordering `searchService.query` returns.
 */
export function rankCandidates<T extends RankableCandidate>(
  candidates: T[],
  parsed: ParsedSearchQuery
): Array<T & { tier: number }> {
  const normalizedQuery = rankQueryText(parsed);
  return candidates
    .map((candidate) => {
      let tier = titleRankTier(candidate.rankTitle, normalizedQuery);
      if (candidate.kind === "pr" && candidate.title) {
        // Promote an exact PR number before slicing a project's page.
        tier = Math.max(tier, searchResultTier({ kind: "pr", title: candidate.title }, normalizedQuery));
      }
      return { ...candidate, tier };
    })
    .sort(compareRanked);
}

/**
 * Snippet marker chars used with the SQLite snippet() function so match
 * offsets survive into typed ranges. \u0001/\u0002 cannot appear in indexed
 * text because ingestion strips control characters.
 */
export const SNIPPET_MARK_START = "\u0001";
export const SNIPPET_MARK_END = "\u0002";

export function extractSnippetRanges(marked: string): { snippet: string; matchRanges: SearchMatchRange[] } {
  let snippet = "";
  const matchRanges: SearchMatchRange[] = [];
  let openStart = -1;
  for (const ch of marked) {
    if (ch === SNIPPET_MARK_START) {
      openStart = snippet.length;
      continue;
    }
    if (ch === SNIPPET_MARK_END) {
      if (openStart >= 0 && snippet.length > openStart) {
        matchRanges.push({ start: openStart, end: snippet.length });
      }
      openStart = -1;
      continue;
    }
    snippet += ch;
  }
  return { snippet, matchRanges };
}

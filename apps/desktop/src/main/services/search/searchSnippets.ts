import type { SearchMatchRange } from "../../../shared/types/search";
import type { SearchIndexAll, FtsSnippetRef, SearchCandidate } from "./searchIndexQuery";
import type { ParsedSearchQuery } from "./searchQueryParser";
import { SNIPPET_MARK_END, SNIPPET_MARK_START, extractSnippetRanges } from "./searchRanking";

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
      // Reject interior hits before scanning a token. On a long repeated
      // character, extending each rejected prefix would be quadratic.
      if (idx > 0 && isTokenCharAt(lower, idx - 1)) {
        from = idx + 1;
        continue;
      }
      let end = idx + needle.text.length;
      if (!needle.isPhrase) {
        while (end < lower.length && end - idx < SNIPPET_MAX_CHARS && isTokenCharAt(lower, end)) end += 1;
      }
      const afterOk = !needle.isPhrase || end >= lower.length || !isTokenCharAt(lower, end);
      if (afterOk) {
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

  firstHitEnd = Math.min(firstHitEnd, winStart + SNIPPET_MAX_CHARS);
  let winEnd = firstHitEnd;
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

  if (winEnd < body.length && /[\uD800-\uDBFF]/.test(body[winEnd - 1]!)) winEnd--;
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
      if (idx > prefix.length && isTokenCharAt(lowerSnippet, idx - 1)) {
        from = idx + 1;
        continue;
      }
      let matchEnd = idx + needle.text.length;
      if (!needle.isPhrase) {
        // FTS5 bare terms are prefix queries (`foo*`), so highlight the full matched token.
        while (matchEnd < maxEnd && isTokenCharAt(lowerSnippet, matchEnd)) matchEnd += 1;
      }
      const afterOk = !needle.isPhrase || matchEnd >= maxEnd || !isTokenCharAt(lowerSnippet, matchEnd);
      if (afterOk) {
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
      candidate.snippet = fromMarked.snippet.slice(0, SNIPPET_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, "");
      const end = candidate.snippet.length;
      candidate.matchRanges = fromMarked.matchRanges
        .filter((range) => range.start < end)
        .map((range) => ({ start: range.start, end: Math.min(end, range.end) }));
    }
  }
}

import type { FilesQuickOpenItem } from "./types/files";

/**
 * Quick open's path ranking, in one place for every caller: a machine's own
 * file index (`fileSearchIndexService.ts`) and the file names an ADE Cloud
 * computer saved before it slept (`cloudMentionSnapshot.ts`), so the `@` menu
 * lists the same files asleep as awake.
 */

/** Starting score for the empty-query browse ranking; one point per path segment is deducted. */
const BROWSE_BASE_SCORE = 100;

/**
 * Empty query browses the workspace: rank shallower paths first. Both
 * separators count so Windows-style paths depth-rank identically.
 */
function scoreBrowseDepth(normalizedPath: string): number {
  let depth = 0;
  for (let i = 0; i < normalizedPath.length; i++) {
    const ch = normalizedPath.charCodeAt(i);
    if (ch === 47 || ch === 92) depth += 1;
  }
  return Math.max(1, BROWSE_BASE_SCORE - depth);
}

function scorePathForNeedle(normalized: string, needle: string): number {
  const idx = normalized.indexOf(needle);
  if (idx < 0) return -1;
  if (normalized.length === needle.length) return 1000;
  if (normalized.endsWith(`/${needle}`) || normalized.endsWith(`\\${needle}`)) return 900;
  return 600 - idx;
}

/** Prepare one query for the whole index. Callers supply already lowercased paths. */
export function createQuickOpenScorer(query: string, allowComposerPrefixFallback: boolean): (normalized: string) => number {
  const needle = query.toLowerCase().trim();
  if (!needle) return scoreBrowseDepth;

  // Composer mentions may have prose after a path with spaces. Keep the
  // original whitespace for direct matches and single spaces for fallbacks.
  const words = allowComposerPrefixFallback ? needle.split(/[ \t]+/) : [];
  const joined = words.join(" ");
  return (normalized) => {
    if (words.length > 1 && !normalized.includes(words[0])) return -1;
    const directScore = scorePathForNeedle(normalized, needle);
    if (directScore >= 0 || words.length < 2) return directScore;
    const isRootLevelPath = !normalized.includes("/") && !normalized.includes("\\");
    let best = -1;
    for (let end = joined.lastIndexOf(" "); end > 0; end = joined.lastIndexOf(" ", end - 1)) {
      const prefix = joined.slice(0, end);
      const score = isRootLevelPath
        ? (normalized.startsWith(prefix) ? 600 : -1)
        : scorePathForNeedle(normalized, prefix);
      if (score < 0) continue;
      // Prefer a longer path prefix when multiple indexed paths share the same
      // beginning. The tiny fractional tie-break preserves existing score tiers.
      best = Math.max(best, score + Math.min(prefix.length, 999) / 1000);
    }
    return best;
  };
}

// The live index already has lowercase names. Saved snapshots hold just paths.
type QuickOpenPath = string | { path: string; lowerPath: string };

function compareMatches(a: FilesQuickOpenItem, b: FilesQuickOpenItem): number {
  return b.score - a.score || a.path.localeCompare(b.path);
}

/** Files, then folders when asked, ranked best first (equal scores by path). */
export function rankQuickOpenPaths(args: {
  files: Iterable<QuickOpenPath>;
  directories?: Iterable<QuickOpenPath>;
  query: string;
  limit: number;
  allowComposerPrefixFallback?: boolean;
  includeDirectories?: boolean;
}): FilesQuickOpenItem[] {
  const limit = Math.trunc(args.limit);
  if (!(limit > 0)) return [];
  const scorePath = createQuickOpenScorer(args.query, Boolean(args.allowComposerPrefixFallback));
  const scored: FilesQuickOpenItem[] = [];
  // Keep a sorted page and at most one more page of contenders. A later
  // match tying the last retained row loses by the stable input order.
  let last: FilesQuickOpenItem | undefined;
  const collect = (paths: Iterable<QuickOpenPath>, isDirectory: boolean) => {
    for (const entry of paths) {
      const path = typeof entry === "string" ? entry : entry.path;
      const score = scorePath(typeof entry === "string" ? entry.toLowerCase() : entry.lowerPath);
      if (score < 0) continue;
      if (last && (score < last.score || (score === last.score && path.localeCompare(last.path) >= 0))) continue;
      scored.push(isDirectory ? { path, score, isDirectory: true } : { path, score });
      if (scored.length === 2 * limit) {
        scored.sort(compareMatches);
        scored.length = limit;
        last = scored[limit - 1];
      }
    }
  };
  collect(args.files, false);
  if (args.includeDirectories && args.directories) collect(args.directories, true);
  scored.sort(compareMatches);
  if (scored.length > limit) scored.length = limit;
  return scored;
}

import type { AdeTurnUsageSummaryRow } from "./types/turnUsage";

/** Every token a turn-usage summary row moved: the whole input side plus output. */
export function turnUsageRowTokens(
  row: Pick<AdeTurnUsageSummaryRow, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
): number {
  return row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
}

/** Format a 0..1 share as a compact percentage ("<1%", "42%"). */
export function formatTurnUsageShare(share: number | undefined): string {
  if (typeof share !== "number" || !Number.isFinite(share) || share <= 0) return "0%";
  const pct = Math.round(share * 100);
  if (pct < 1) return "<1%";
  return `${Math.min(100, pct)}%`;
}

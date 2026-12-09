import type { CtoTidySummary } from "../../../shared/types";
import { pluralCount } from "../../../shared/formatting";

/** "Merged 4 duplicates, archived 3 unused notes, cleared 2 finished to-dos." Empty when it took nothing out. */
export function describeTidy(tidy: CtoTidySummary): string {
  const parts = [
    tidy.merged ? `merged ${pluralCount(tidy.merged, "duplicate")}` : null,
    tidy.archived ? `archived ${pluralCount(tidy.archived, "unused note")}` : null,
    tidy.clearedWork ? `cleared ${pluralCount(tidy.clearedWork, "finished to-do")}` : null,
  ].filter(Boolean) as string[];
  if (!parts.length) return "";
  const sentence = parts.join(", ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

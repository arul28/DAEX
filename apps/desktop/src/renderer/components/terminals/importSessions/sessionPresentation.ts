import { importProviderLabel } from "../../../../shared/externalSessionPolicy";
import { relativeTimeCompact, relativeWhen } from "../../../lib/format";
import type { ExternalSessionSummary } from "./contract";

export function formatUpdatedAt(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  return relativeWhen(new Date(ms).toISOString());
}

/** Short relative time for list rows: "13m", "2d". */
export function formatUpdatedAtCompact(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  return relativeTimeCompact(new Date(ms).toISOString());
}

/** "1 prompt", "1,100 prompts"; empty when the count is unknown. */
export function formatPromptCount(count: number | null | undefined): string {
  if (count == null || !Number.isFinite(count)) return "";
  return `${count.toLocaleString()} prompt${count === 1 ? "" : "s"}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Date grouping label for the import list. */
export function sessionDateGroup(ms: number | null | undefined, now = Date.now()): string {
  if (ms == null || !Number.isFinite(ms)) return "Older";
  const today = startOfLocalDay(now);
  const then = startOfLocalDay(ms);
  if (then === today) return "Today";
  if (then === today - DAY_MS) return "Yesterday";
  if (now - ms < 7 * DAY_MS) {
    return new Date(ms).toLocaleDateString(undefined, { weekday: "long" });
  }
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Collapses a prompt to one line so it can stand in as a heading. */
function asHeadingText(value: string | null | undefined): string | null {
  const collapsed = value?.replace(/\s+/gu, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > 72 ? `${collapsed.slice(0, 71).trimEnd()}…` : collapsed;
}

/**
 * Rows lead with a real provider-persisted title when there is one. Most Claude
 * CLI transcripts have none, which is why every such row used to degrade to
 * "ADE · 9m ago" — the folder name and a timestamp, telling you nothing about
 * the thread. The opening prompt (`preview`) is a far better name for the work,
 * so it comes next, and path+time stays as the last resort.
 */
export function sessionHeading(summary: ExternalSessionSummary): string {
  const title = summary.title?.trim();
  if (title) return title;
  const opening = asHeadingText(summary.preview);
  if (opening) return opening;
  // No title and no opening prompt: the first user message the host sampled,
  // then a plain label. The row already shows the lane and the time, so the
  // old "<folder> · 41d ago" fallback repeated both and named nothing.
  const firstUser = summary.messages?.find((message) => message.role === "user")?.text;
  const sampled = asHeadingText(firstUser ?? null);
  if (sampled) return sampled;
  return `Untitled ${importProviderLabel(summary.provider)} chat`;
}

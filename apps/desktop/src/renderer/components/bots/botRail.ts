import type { BotSummary } from "../../../shared/types/bots";

/**
 * The Scouts rail's rest order. Scouts waiting on the
 * person come first (the longest waiting on top), then the most recently
 * active (its last reply, else when it was made). Ties go by name and id, so
 * the order never shuffles between reads.
 */

function activityAt(bot: BotSummary): number {
  const at = Date.parse(bot.status?.lastReplyAt ?? "") || Date.parse(bot.createdAt) || 0;
  return Number.isFinite(at) ? at : 0;
}

/** True when a scout matches the rail's search (its name, case and spacing ignored). */
export function botMatchesQuery(bot: Pick<BotSummary, "name">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || bot.name.toLowerCase().includes(needle);
}

function waitingSince(bot: BotSummary): number {
  const at = Date.parse(bot.status?.needsYouSince ?? "");
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

const byNameThenId = (a: BotSummary, b: BotSummary) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** The order of unpinned, ungrouped scouts: the ones waiting on the person first, then most recently active. */
export function botRestOrder(bots: Iterable<BotSummary>): BotSummary[] {
  const waiting = [...bots].filter((bot) => bot.status?.needsYou === true)
    .sort((a, b) => waitingSince(a) - waitingSince(b) || byNameThenId(a, b));
  const rest = [...bots].filter((bot) => bot.status?.needsYou !== true)
    .sort((a, b) => activityAt(b) - activityAt(a) || byNameThenId(a, b));
  return [...waiting, ...rest];
}

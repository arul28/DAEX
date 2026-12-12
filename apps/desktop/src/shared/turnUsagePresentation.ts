import { BRAND } from "./brand";
import type { AdeTurnUsageSessionRole, AdeTurnUsageSummaryRow } from "./types/turnUsage";

/** Every token a turn-usage summary row moved: the whole input side plus output. */
export function turnUsageRowTokens(
  row: Pick<AdeTurnUsageSummaryRow, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
): number {
  return row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
}

/**
 * A row's tokens split the way they cost: `fresh` is new input, cache writes
 * and output; `cached` is input read back from the cache, which bills at a
 * fraction of the price and dominates long chats.
 */
export function turnUsageTokenSplit(
  row: Pick<AdeTurnUsageSummaryRow, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
): { fresh: number; cached: number } {
  return { fresh: row.inputTokens + row.cacheWriteTokens + row.outputTokens, cached: row.cacheReadTokens };
}

/** Format a 0..1 share as a compact percentage ("<1%", "42%"). */
export function formatTurnUsageShare(share: number | undefined): string {
  if (typeof share !== "number" || !Number.isFinite(share) || share <= 0) return "0%";
  const pct = Math.round(share * 100);
  if (pct < 1) return "<1%";
  return `${Math.min(100, pct)}%`;
}

type SessionRowFacts = Pick<
  AdeTurnUsageSummaryRow,
  | "sessionId"
  | "sessionTitle"
  | "identityKey"
  | "isSubagent"
  | "surface"
  | "inProject"
  | "role"
  | "projectName"
  | "projectKind"
  | "rootSessionTitle"
  | "parentSessionTitle"
  | "helperCalls"
>;

/** The bots noun as a capitalized word ("Scout"). */
export const SCOUT_WORD = `${BRAND.BOT_NOUN.charAt(0).toUpperCase()}${BRAND.BOT_NOUN.slice(1)}`;

/**
 * A row's role, from the brain's `role` or, on an older brain, from its marks
 * and where it ran. The ledger names rows with this same function.
 */
export function turnUsageRowRole(
  row: Pick<SessionRowFacts, "role" | "isSubagent" | "identityKey" | "surface" | "projectKind">,
): AdeTurnUsageSessionRole {
  if (row.role) return row.role;
  if (row.isSubagent) return "subagent";
  if (row.identityKey === "cto" || row.projectKind === "scouts") return "scout";
  if (row.surface === "automation") return "automation";
  if (row.surface === "personal" || row.projectKind === "personal") return "personal";
  return "chat";
}

/** Each role's word in a list ("Subagent") and its name for a chat with no title. */
const ROLE_WORDS: Record<AdeTurnUsageSessionRole, { word: string; untitled: string }> = {
  scout: { word: SCOUT_WORD, untitled: `${SCOUT_WORD} chat` },
  subagent: { word: "Subagent", untitled: "Subagent" },
  automation: { word: "Automation", untitled: "Automation run" },
  personal: { word: "Personal chat", untitled: "Personal chat" },
  chat: { word: "Chat", untitled: "Untitled chat" },
};

/** Shortens `text` to `max` characters with an ellipsis. */
export function clipTurnUsageText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * A chat's name in a usage list. A scout's own chat is the scout's name; a
 * chat with a title is its title; a subagent with none is named by the chat
 * that started it; the rest say what kind of chat they were.
 */
export function turnUsageSessionLabel(row: SessionRowFacts, scoutName?: string | null): string {
  const role = turnUsageRowRole(row);
  const scout = scoutName?.trim() || null;
  if (role === "scout" && scout) return scout;
  const title = row.sessionTitle?.trim();
  if (title) return title;
  const via = row.rootSessionTitle?.trim() || row.parentSessionTitle?.trim() || null;
  if (role === "subagent" && via) return `Subagent of ${clipTurnUsageText(via, 48)}`;
  const shortId = (row.sessionId ?? "").slice(0, 8);
  const kind = ROLE_WORDS[role].untitled;
  return shortId ? `${kind} · ${shortId}` : kind;
}

/**
 * A row's one-line kind for a compact list: what it is, then where it ran
 * ("Subagent · acme-web"). The full story (who started it, helper calls)
 * belongs in the row's detail, not in this line.
 */
export function turnUsageSessionKind(row: SessionRowFacts): string {
  const word = ROLE_WORDS[turnUsageRowRole(row)].word;
  const project = row.projectName && row.projectKind !== "scouts" ? row.projectName : null;
  return project ? `${word} · ${project}` : word;
}

/**
 * The line under a chat's name: where it ran and what it is. For example
 * "my-app · Subagent · via Fix the login bug · +3 helper calls".
 */
export function turnUsageSessionSubtitle(row: SessionRowFacts, scoutName?: string | null): string {
  const role = turnUsageRowRole(row);
  const scout = scoutName?.trim() || null;
  const parts: string[] = [];
  if (row.projectName && row.projectKind !== "scouts") parts.push(row.projectName);
  if (role === "scout") parts.push(scout && turnUsageSessionLabel(row, scout) !== scout ? `${SCOUT_WORD} · ${scout}` : SCOUT_WORD);
  else if (role === "subagent") parts.push(scout ? `Subagent of ${BRAND.BOT_NOUN} ${scout}` : ROLE_WORDS.subagent.word);
  else if (role !== "chat") parts.push(ROLE_WORDS[role].word);
  else if (scout) parts.push(`${SCOUT_WORD} · ${scout}`);
  const via = row.rootSessionTitle?.trim() || row.parentSessionTitle?.trim() || null;
  if (role === "subagent" && via && row.sessionTitle?.trim()) parts.push(`via ${clipTurnUsageText(via, 40)}`);
  const helpers = row.helperCalls ?? 0;
  if (helpers > 0) parts.push(`+${helpers} helper ${helpers === 1 ? "call" : "calls"}`);
  return parts.join(" · ");
}

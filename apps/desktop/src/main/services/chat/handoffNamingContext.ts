import { BRAND } from "../../../shared/brand";
import { cutTextAtCodePoint } from "../../../shared/codePointText";
import type { AgentChatEventEnvelope } from "../../../shared/types";

/**
 * What a handoff or fork tells the title and lane-name helpers: the brief's
 * own goal and next step, or the requests a fork kept. The brief builders read
 * the same headings and stock lines from here, so the filter below cannot
 * drift from the text it filters.
 */

export const BRIEF_SECTION_HEADINGS = Object.freeze({
  goal: "Current goal",
  context: "Important decisions and preserved context",
  artifacts: "Files, commands, and errors to preserve",
  nextAction: "Next action or open issue",
});

/** Stock lines the brief writes when the source had nothing better to say. */
export const BRIEF_STOCK_LINES = Object.freeze({
  goal: `Continue the same ${BRAND.NAME} work item from the previous chat.`,
  noSummary: "No explicit summary was available, so rely on the transcript excerpt below.",
  noArtifacts: "No concrete file changes, commands, or errors were captured in the transcript tail.",
  nextAction: "Continue from the preserved context and resolve the next open issue without restarting discovery.",
  displayHeader: "Chat handoff from previous session",
});

const BRIEF_STOCK_LINES_LOWER = new Set(Object.values(BRIEF_STOCK_LINES).map((line) => line.toLowerCase()));

export const FORK_TITLE_CONTEXT_MAX_CHARS = 280;
const LANE_NAMING_PROMPT_MAX_CHARS = 1200;

const oneLine = (text: string): string =>
  cutTextAtCodePoint(text.replace(/\s+/g, " ").trim(), FORK_TITLE_CONTEXT_MAX_CHARS);

export type BriefHighlights = {
  /** First real line under "Current goal". */
  goal: string | null;
  /** First real line under "Next action or open issue". */
  nextAction: string | null;
  /** The first two real lines anywhere, for a brief without those sections. */
  leading: string[];
};

/** One pass over a brief: list markers, headings and stock lines dropped. */
export function parseBriefHighlights(brief: string): BriefHighlights {
  const goalHeading = BRIEF_SECTION_HEADINGS.goal.toLowerCase();
  const nextHeading = BRIEF_SECTION_HEADINGS.nextAction.toLowerCase();
  let section: string | null = null;
  const highlights: BriefHighlights = { goal: null, nextAction: null, leading: [] };
  for (const rawLine of brief.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const heading = line.match(/^#{1,6}\s+(.+)$/);
      if (heading) section = heading[1]!.trim().toLowerCase();
      continue;
    }
    const cleaned = line.replace(/^(?:[-*•>]+|\d+[.)])\s+/, "").trim();
    if (!cleaned || BRIEF_STOCK_LINES_LOWER.has(cleaned.toLowerCase())) continue;
    const text = oneLine(cleaned);
    if (section === goalHeading && !highlights.goal) highlights.goal = text;
    if (section === nextHeading && !highlights.nextAction) highlights.nextAction = text;
    if (highlights.leading.length < 2) highlights.leading.push(text);
  }
  return highlights;
}

/** Title-prompt lines for a brief handoff: its goal and next step. */
export function briefTitleContext(brief: string): string[] | undefined {
  const { goal, nextAction, leading } = parseBriefHighlights(brief);
  const lines: string[] = [];
  if (goal) lines.push(`Handoff goal: ${goal}`);
  if (nextAction && nextAction !== goal) lines.push(`Next action: ${nextAction}`);
  if (!lines.length) lines.push(...leading.map((line) => `Handoff context: ${line}`));
  return lines.length ? lines : undefined;
}

/** What a brief handoff's first title reads instead of the boilerplate display text: the note wins. */
export function buildBriefAutoTitleSeed(brief: string, handoffNote: string | null): string | null {
  const note = handoffNote?.trim();
  if (note) return note;
  const { goal, nextAction, leading } = parseBriefHighlights(brief);
  return goal ?? nextAction ?? leading[0] ?? null;
}

/**
 * Title-prompt lines for a fork: the source's title, its first request and the
 * last one before the fork point. The first names the subject; the last is
 * what the fork's own follow-up ("now do the same for mobile") refers to.
 */
export function forkTitleContext(
  sourceTitle: string | null | undefined,
  envelopes: readonly AgentChatEventEnvelope[],
): string[] | undefined {
  const requests = envelopes.flatMap(({ event }) => {
    if (event.type !== "user_message") return [];
    const text = (event.displayText ?? event.text).replace(/\s+/g, " ").trim();
    return text.length ? [cutTextAtCodePoint(text, FORK_TITLE_CONTEXT_MAX_CHARS)] : [];
  });
  const first = requests[0];
  const last = requests.length > 1 ? requests[requests.length - 1] : undefined;
  const lines = [
    sourceTitle?.trim() ? `Forked from chat: ${sourceTitle.trim()}` : null,
    first ? `Earlier request: ${first}` : null,
    last ? `Latest earlier request: ${last}` : null,
  ].filter((line): line is string => line != null);
  return lines.length ? lines : undefined;
}

/** The lane-name request for a handoff's new lane: the note (or first message) first, then what was carried over. */
export function buildHandoffLaneNamingPrompt(
  note: string | null | undefined,
  context: readonly string[] | null | undefined,
): string {
  const parts = [
    note?.trim() || null,
    context?.length ? context.join("\n") : null,
  ].filter((part): part is string => Boolean(part && part.trim().length));
  return cutTextAtCodePoint(parts.join("\n\n"), LANE_NAMING_PROMPT_MAX_CHARS);
}

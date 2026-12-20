import { redactSecrets } from "../../shared/utils";

/**
 * Compact, prompt-cached identity + memory brief for Scout Live Screen.
 *
 * Built ONCE when Live Screen starts and appended to the Layer-2 motor's
 * constant system instruction so providers keep it prompt-cached for the
 * entire session (~0 ms per-turn cost) while making Layer 2 and Layer 3
 * feel like ONE unified Scout.
 */

export const SCOUT_LIVE_BRIEF_MAX_CHARS = 3_600;

export type ScoutBriefMessage = {
  role: string;
  text: string;
};

export type BuildScoutLiveBriefInput = {
  scoutName: string;
  personality?: string | null;
  persona?: string | null;
  userName?: string | null;
  aboutYouText?: string | null;
  memoryMarkdown?: string | null;
  rulesMarkdown?: string | null;
  openWorkSummary?: string | null;
  storySummary?: string | null;
  recentMessages?: ReadonlyArray<ScoutBriefMessage> | null;
  /** Optional override for the total character budget (defaults to 3,600). */
  maxChars?: number;
};

const MAX_RECENT_MESSAGES = 10;
const MAX_SINGLE_MESSAGE_CHARS = 180;

/**
 * Strips fenced code blocks, XML/tool dumps, long raw JSON blobs, and secrets
 * from freeform text so only compact human-readable context enters the brief.
 */
function sanitizePlainText(raw: string | null | undefined, collapseLines = false): string {
  if (!raw || typeof raw !== "string") return "";
  let text = redactSecrets(raw);
  // Strip fenced code blocks (```...``` or ~~~...~~~)
  text = text.replace(/```[\s\S]*?```/g, " [code omitted] ");
  text = text.replace(/~~~[\s\S]*?~~~/g, " [code omitted] ");
  // Strip XML/HTML-style tool or system dumps
  text = text.replace(/<(?:tool_result|tool_use|function_calls|system-reminder|antml:[\w-]+)[\s\S]*?<\/(?:tool_result|tool_use|function_calls|system-reminder|antml:[\w-]+)>/gi, " ");
  // Drop lines that look like raw JSON payloads / stack traces / base64 dumps
  const cleanedLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (line.length > 140 && /^[\[{"]/.test(line)) return false;
      if (/^at\s+\S+\s+\([^)]+:\d+:\d+\)$/.test(line)) return false;
      if (/[A-Za-z0-9+/=]{120,}/.test(line)) return false;
      return true;
    });
  const joined = collapseLines ? cleanedLines.join(" ") : cleanedLines.join("\n");
  return joined.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function clipBudget(text: string, maxChars: number): string {
  if (maxChars <= 0 || !text) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatRecentMessages(
  messages: ReadonlyArray<ScoutBriefMessage> | null | undefined,
  budgetChars: number,
): string {
  if (!messages?.length || budgetChars < 40) return "";
  const eligible: Array<{ speaker: string; text: string }> = [];
  for (const msg of messages) {
    const role = typeof msg?.role === "string" ? msg.role.trim().toLowerCase() : "";
    if (role !== "user" && role !== "assistant") continue;
    const clean = sanitizePlainText(msg.text, true);
    if (!clean || clean === "[code omitted]") continue;
    const clipped = clipBudget(clean, MAX_SINGLE_MESSAGE_CHARS);
    eligible.push({ speaker: role === "user" ? "User" : "You", text: clipped });
  }
  if (!eligible.length) return "";
  const tail = eligible.slice(-MAX_RECENT_MESSAGES);
  // Keep newest messages first if tight on budget, then restore chronological order.
  const keptReversed: string[] = [];
  let used = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = `- ${tail[i]!.speaker}: ${tail[i]!.text}`;
    const nextUsed = used + (keptReversed.length ? 1 : 0) + line.length;
    if (nextUsed > budgetChars) {
      if (keptReversed.length === 0) {
        keptReversed.push(clipBudget(line, budgetChars));
      }
      break;
    }
    keptReversed.push(line);
    used = nextUsed;
  }
  return keptReversed.reverse().join("\n");
}

/**
 * Builds a single deterministic, secret-scrubbed Scout Live brief capped at
 * ~3,600 chars (~900 tokens) for prompt-cached Layer-2 execution.
 */
export function buildScoutLiveBrief(input: BuildScoutLiveBriefInput): string {
  const maxChars = Math.max(400, Math.min(8_000, Math.floor(input.maxChars ?? SCOUT_LIVE_BRIEF_MAX_CHARS)));
  const scoutName = sanitizePlainText(input.scoutName, true).slice(0, 60) || "Scout";
  const personality = sanitizePlainText(input.personality, true).slice(0, 40);
  const userName = sanitizePlainText(input.userName, true).slice(0, 60);
  const persona = clipBudget(sanitizePlainText(input.persona, true), 180);

  const identityParts = [
    `Identity: You are ${scoutName}${personality ? ` (tone: ${personality})` : ""}${userName ? `, assisting ${userName}` : ""}.`,
  ];
  if (persona) identityParts.push(`Persona: ${persona}`);

  const sections: string[] = [identityParts.join(" ")];
  const pushSection = (heading: string, raw: string | null | undefined, sectionBudget: number): void => {
    const clean = sanitizePlainText(raw, false);
    if (!clean) return;
    const clipped = clipBudget(clean, sectionBudget);
    if (!clipped) return;
    sections.push(`${heading}\n${clipped}`);
  };

  pushSection("About the user:", input.aboutYouText, 500);
  pushSection("Standing rules:", input.rulesMarkdown, 480);
  pushSection("Key memory:", input.memoryMarkdown, 700);
  pushSection("Open work:", input.openWorkSummary, 420);
  pushSection("Story so far:", input.storySummary, 380);

  const usedSoFar = sections.join("\n\n").length;
  const recentHeader = "Recent conversation:";
  const remainingForRecent = maxChars - usedSoFar - recentHeader.length - 4;
  if (remainingForRecent >= 60) {
    const recentBlock = formatRecentMessages(input.recentMessages, Math.min(900, remainingForRecent));
    if (recentBlock) {
      sections.push(`${recentHeader}\n${recentBlock}`);
    }
  }

  return clipBudget(sections.join("\n\n"), maxChars);
}

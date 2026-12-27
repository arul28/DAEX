/**
 * A Lead's child reports whose turn failed before its provider had the prompt.
 *
 * Such a report is in the chat, but the model never read it, and its outbox
 * copy is spent. It waits here, saved with the chat, and goes in the prompt of
 * the Lead's next turn. It starts no turn and writes no transcript row. Once a
 * prompt may have reached a provider, its reports leave this list: a report is
 * never sent on a guess.
 */

export type MissedLeadReport = {
  childSessionId: string;
  childTurnId: string | null;
  text: string;
};

/** The reports one turn holds until its provider has the prompt. */
export type LeadReportHold = {
  /** The reports this message itself delivers. */
  own: readonly MissedLeadReport[];
  /** Missed reports the prompt carries or already says. */
  carried: readonly MissedLeadReport[];
  /** The send went past every refusal, so the provider path decides. */
  accepted: boolean;
  /** The provider has the prompt, or may have it. */
  handedOver: boolean;
};

const MAX_MISSED_LEAD_REPORTS = 20;
const MAX_CARRIED_CHARS = 100_000;
const HEADER = "Reports from your crew. DAEX could not deliver them in an earlier turn. They are not from the user:";
const DIVIDER = "New message:";

const sameReport = (a: MissedLeadReport, b: MissedLeadReport): boolean =>
  a.childSessionId === b.childSessionId && a.childTurnId === b.childTurnId && a.text === b.text;

export function withoutLeadReports(
  staged: readonly MissedLeadReport[],
  removed: readonly MissedLeadReport[],
): MissedLeadReport[] {
  return staged.filter((report) => !removed.some((other) => sameReport(report, other)));
}

export function withMissedLeadReports(
  staged: readonly MissedLeadReport[],
  added: readonly MissedLeadReport[],
): MissedLeadReport[] {
  return [...withoutLeadReports(staged, added), ...added].slice(-MAX_MISSED_LEAD_REPORTS);
}

export function parseMissedLeadReports(value: unknown): MissedLeadReport[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is MissedLeadReport =>
    Boolean(item) && typeof item.childSessionId === "string" && typeof item.text === "string"
    && (item.childTurnId === null || typeof item.childTurnId === "string"))
    .slice(-MAX_MISSED_LEAD_REPORTS);
}

/**
 * Puts the missed reports ahead of a turn's prompt, oldest first. A report the
 * prompt already has (a Retry of the failed message) is held but not repeated.
 * One with no room waits for the next turn.
 */
export function carryMissedLeadReports(
  staged: readonly MissedLeadReport[],
  promptText: string,
  promptMaxChars = Infinity,
): { promptText: string; carried: MissedLeadReport[] } {
  const carried: MissedLeadReport[] = [];
  const texts: string[] = [];
  let room = Math.min(MAX_CARRIED_CHARS, promptMaxChars - promptText.length - HEADER.length - DIVIDER.length - 8);
  for (const report of staged) {
    if (!promptText.includes(report.text)) {
      if (report.text.length + 2 > room) break;
      room -= report.text.length + 2;
      texts.push(report.text);
    }
    carried.push(report);
  }
  return {
    promptText: texts.length ? [HEADER, ...texts, `${DIVIDER}\n${promptText}`].join("\n\n") : promptText,
    carried,
  };
}

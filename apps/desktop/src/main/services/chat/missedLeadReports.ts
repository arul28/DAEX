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

const MAX_MISSED_LEAD_REPORTS = 200;
const MAX_CARRIED_SIZE = 100_000;
const HEADER = "Reports from your crew. DAEX could not deliver them in an earlier turn. They are not from the user:";
const DIVIDER = "New message:";

const normalizeTurnId = (turnId: string | null | undefined): string | null => {
  const trimmed = typeof turnId === "string" ? turnId.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
};

const sameReport = (a: MissedLeadReport, b: MissedLeadReport): boolean => {
  if (a.childSessionId !== b.childSessionId) return false;
  const aTurn = normalizeTurnId(a.childTurnId);
  const bTurn = normalizeTurnId(b.childTurnId);
  if (aTurn !== null && bTurn !== null) return aTurn === bTurn;
  return aTurn === bTurn && a.text === b.text;
};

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
  let next: MissedLeadReport[] = [...staged];
  for (const report of added) {
    const normalized: MissedLeadReport = {
      childSessionId: report.childSessionId,
      childTurnId: normalizeTurnId(report.childTurnId),
      text: report.text,
    };
    next = [...withoutLeadReports(next, [normalized]), normalized];
  }
  return next.slice(-MAX_MISSED_LEAD_REPORTS);
}

export function parseMissedLeadReports(value: unknown): MissedLeadReport[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is MissedLeadReport => {
      if (!item || typeof item !== "object") return false;
      const record = item as Record<string, unknown>;
      return typeof record.childSessionId === "string"
        && typeof record.text === "string"
        && (record.childTurnId === null || typeof record.childTurnId === "string");
    })
    .map((item): MissedLeadReport => ({
      childSessionId: item.childSessionId,
      childTurnId: normalizeTurnId(item.childTurnId),
      text: item.text,
    }))
    .slice(-MAX_MISSED_LEAD_REPORTS);
}

/**
 * Puts the missed reports ahead of a turn's prompt, oldest first. A report the
 * prompt already has (a Retry of the failed message) is held but not repeated.
 * One with no room waits for a later turn, and does not hold back the others.
 * `sizeOf` counts as the provider's own limit does.
 */
export function carryMissedLeadReports(
  staged: readonly MissedLeadReport[],
  promptText: string,
  promptMax = Infinity,
  sizeOf: (text: string) => number = (text) => text.length,
): { promptText: string; carried: MissedLeadReport[] } {
  let room = Math.min(MAX_CARRIED_SIZE, promptMax - sizeOf(promptText) - HEADER.length - DIVIDER.length - 8);
  const texts: string[] = [];
  const carried: MissedLeadReport[] = [];
  for (const report of staged) {
    if (!promptText.includes(report.text)) {
      const size = sizeOf(report.text) + 2;
      if (size > room) continue;
      room -= size;
      texts.push(report.text);
    }
    carried.push(report);
  }
  return {
    promptText: texts.length ? [HEADER, ...texts, `${DIVIDER}\n${promptText}`].join("\n\n") : promptText,
    carried,
  };
}

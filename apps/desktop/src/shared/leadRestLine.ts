/** What a DAEX Lead's status line says while no turn of it runs. Pure, for the brain and every renderer. */

import { prWatchHint, type SessionActivePrWatch } from "./prWatch";

/** "Working on the login bug": a status line that claims work goes on right now. "Waiting for review" doesn't. */
const WORK_CLAIM_NOTE = /^(?:(?:still|now|currently)\s+)?(?!(?:waiting|awaiting|pending|standing|nothing|everything|anything|something|missing|during|remaining|holding|pausing)\b)[a-z]{2,}ing\b/i;

/** "Testing done" ends on its result; "Working on the merged branch" only names one. */
const FINISHED_NOTE = /\b(?:done|completed?|finished|merged|passed)\W*$/i;

/** A Lead's status line while no turn of it runs: null when it claims work that is over. */
export function leadNoteAtRest(note: string | null | undefined): string | null {
  const line = note?.trim();
  return line && (FINISHED_NOTE.test(line) || !WORK_CLAIM_NOTE.test(line)) ? line : null;
}

/** What a Lead at rest waits for on its own: a pull request it watches or its next scheduled check. */
export function leadWaitsForLine(
  lead: { activePrWatch?: SessionActivePrWatch | null; nextWakeAt?: string | null },
  nowMs: number = Date.now(),
): string | null {
  if (lead.activePrWatch) return `Waiting for ${prWatchHint(lead.activePrWatch) ?? "a pull request"}`;
  return lead.nextWakeAt && Date.parse(lead.nextWakeAt) > nowMs ? "Waiting for its next check" : null;
}

/**
 * What the saved copy of a Lead says while its computer sleeps: whom it waits
 * for, else its own last words, else that it is done. Null: its status alone
 * says it (a turn that was stopped).
 */
export function leadRestLine(args: {
  note: string | null | undefined;
  needsPerson: boolean;
  crewAtWork: number;
  /** {@link leadWaitsForLine} */
  waitsFor: string | null;
  stopped: boolean;
}): string | null {
  if (args.needsPerson) return "Needs you";
  if (args.crewAtWork > 0) return `Waiting for ${args.crewAtWork} ${args.crewAtWork === 1 ? "thread" : "threads"}`;
  return leadNoteAtRest(args.note) ?? args.waitsFor ?? (args.stopped ? null : "Done");
}

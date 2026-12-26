/** What a DAEX Lead's status line says while no turn of it runs. Pure, for the brain and every renderer. */

import { prWatchHint, type SessionActivePrWatch } from "./prWatch";

/** What a session waits for on its own: a pull request it watches, its next scheduled check. */
type SessionWaits = { activePrWatch?: SessionActivePrWatch | null; nextWakeAt?: string | null };

/** Ends on the finished work: "Login fix merged", "Done: all three shipped". A finished first word says nothing of the rest. */
const FINISHED_NOTE = /\b(?:done|completed?|finished|merged|shipped|passed)\W*$/i;

/**
 * Words that leave open whether it is over: "Not done", "Merging once checks
 * passed", "2 of 5 done", "Deploy blocked, PR merged". More than one clause or
 * sentence is unsure too, as only the last one is read. Broad on purpose: a
 * finished note that goes missing costs little, a stale claim of work misleads.
 */
const UNSURE_NOTE = /\b(?:\w+ing|no|not|never|\w+n['’]t|yet|still|now|next|then|until|till|when|once|if|after|before|while|but|except|almost|nearly|half|part\w*|some|first|to|be|will|should|must|can|could|may|might|needs?|waits?|left|remain\w*|started|queued|in progress|under ?way|and|active|pending|open|blocked|stuck|broken|fail\w*)\b|\d\s*(?:\/|of)\s*\d|[?…,;\n]|[.!]\s+\S|\s[-–—]\s/i;

/** The lines `leadRestLine` makes itself, as a saved copy carries them. */
const REST_LINE = /^(?:Needs you|Done|Waiting for (?:\d+ threads?|PR #\d+|\d+ pull requests|a pull request|its next check|a thread's next check))$/;

/** The agent's own last words, only when they surely say that something is finished. */
function finishedNote(note: string | null | undefined): string | null {
  const line = note?.trim();
  return line && FINISHED_NOTE.test(line) && !UNSURE_NOTE.test(line) ? line : null;
}

/** A Lead's status line while no turn of it runs: null unless it is a finished note or DAEX's own resting line. */
export function leadNoteAtRest(note: string | null | undefined): string | null {
  const line = note?.trim();
  return line && REST_LINE.test(line) ? line : finishedNote(line);
}

/** What a Lead at rest waits for on its own: a pull request it watches or its next scheduled check. */
export function leadWaitsForLine(lead: SessionWaits, nowMs: number = Date.now()): string | null {
  if (lead.activePrWatch) return `Waiting for ${prWatchHint(lead.activePrWatch) ?? "a pull request"}`;
  return lead.nextWakeAt && Date.parse(lead.nextWakeAt) > nowMs ? "Waiting for its next check" : null;
}

/** What a Lead waits for through the children that only wait themselves; null when none does. */
export function crewWaitsForLine(waiting: readonly SessionWaits[], nowMs: number = Date.now()): string | null {
  if (waiting.length !== 1) return waiting.length > 1 ? `Waiting for ${waiting.length} threads` : null;
  const only = waiting[0]!;
  if (only.activePrWatch) return leadWaitsForLine(only, nowMs);
  return leadWaitsForLine(only, nowMs) ? "Waiting for a thread's next check" : "Waiting for 1 thread";
}

/**
 * What the saved copy of a Lead says while its computer sleeps: whom or what
 * it waits for, else its own last words when they say it finished, else that
 * it is done. Null: its status alone says it (a turn that was stopped).
 */
export function leadRestLine(args: {
  note: string | null | undefined;
  needsPerson: boolean;
  crewAtWork: number;
  /** {@link leadWaitsForLine}, else {@link crewWaitsForLine} */
  waitsFor: string | null;
  stopped: boolean;
}): string | null {
  if (args.needsPerson) return "Needs you";
  if (args.crewAtWork > 0) return `Waiting for ${args.crewAtWork} ${args.crewAtWork === 1 ? "thread" : "threads"}`;
  return args.waitsFor ?? finishedNote(args.note) ?? (args.stopped ? null : "Done");
}

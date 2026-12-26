/** What a DAEX Lead's status line says while no turn of it runs. Pure, for the brain and every renderer. */

import { prWatchHint, type SessionActivePrWatch } from "./prWatch";

/** What a session waits for on its own: a pull request it watches, its next scheduled check. */
type SessionWaits = { activePrWatch?: SessionActivePrWatch | null; nextWakeAt?: string | null };

/** The lines `leadRestLine` makes itself, as a saved copy carries them. */
const REST_LINE = /^(?:Needs you|Done|Waiting for (?:\d+ threads?|PR #\d+|\d+ pull requests|a pull request|its next check|a thread's next check))$/;
const ASLEEP_NOTE_PREFIX = "Asleep. Last note: ";

/** The Lead's own last note in what a saved copy carries; null when that is a line of DAEX. */
export function leadNoteOfRestLine(line: string | null | undefined): string | null {
  const text = line?.trim();
  if (!text || REST_LINE.test(text)) return null;
  return text.startsWith(ASLEEP_NOTE_PREFIX) ? text.slice(ASLEEP_NOTE_PREFIX.length).trim() || null : text;
}

/** A Lead's status line while no turn of it runs. Its own note is told as the past: what it said can be over by now. */
export function leadNoteAtRest(note: string | null | undefined): string | null {
  const line = note?.trim();
  if (!line) return null;
  return REST_LINE.test(line) || line.startsWith(ASLEEP_NOTE_PREFIX) ? line : `Last note: ${line}`;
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
 * it waits for, else its own last note, told as the past, else that it is
 * done. Null: its status alone says it (a turn that was stopped).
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
  if (args.waitsFor) return args.waitsFor;
  const note = leadNoteOfRestLine(args.note);
  return note ? `${ASLEEP_NOTE_PREFIX}${note}` : args.stopped ? null : "Done";
}

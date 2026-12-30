/** What a DAEX Lead's status line says while no turn of it runs. Pure, for the brain and every renderer. */

import { formatScheduledWakeLabel } from "./leadOperationalState";
import { prWatchHint, type SessionActivePrWatch } from "./prWatch";

/** What a session waits for on its own: a pull request it watches, its next scheduled check. */
type SessionWaits = {
  activePrWatch?: SessionActivePrWatch | null;
  nextWakeAt?: string | null;
  nextWakePurpose?: string | null;
};

/**
 * A Lead's status line while no turn of it runs, to show and never to save: what it waits for (`leadRestLine`), else its
 * own whole note, told as the past, as what it said can be over by now. `asleep`: its computer sleeps.
 */
export function leadLineAtRest(
  lead: { restLine?: string | null; statusNote?: string | null },
  asleep = false,
): string | null {
  const note = lead.statusNote?.trim();
  return lead.restLine?.trim() || (note ? `${asleep ? "Asleep. " : ""}Last note: ${note}` : null);
}

/** What a Lead at rest waits for on its own: a pull request it watches or its next scheduled check. */
export function leadWaitsForLine(
  lead: SessionWaits,
  nowMs: number = Date.now(),
  formatClockTime?: (ms: number, nowMs: number) => string,
): string | null {
  if (lead.activePrWatch) return `Waiting for ${prWatchHint(lead.activePrWatch) ?? "a pull request"}`;
  if (!lead.nextWakeAt || Date.parse(lead.nextWakeAt) <= nowMs) return null;
  return formatScheduledWakeLabel({
    nextWakeAt: lead.nextWakeAt,
    purpose: lead.nextWakePurpose,
    nowMs,
    formatClockTime,
  }) ?? "Waiting for next check";
}

/** What a Lead waits for through the children that only wait themselves; null when none does. */
export function crewWaitsForLine(
  waiting: readonly SessionWaits[],
  nowMs: number = Date.now(),
  formatClockTime?: (ms: number, nowMs: number) => string,
): string | null {
  if (waiting.length !== 1) return waiting.length > 1 ? `Waiting for ${waiting.length} chats` : null;
  const only = waiting[0]!;
  if (only.activePrWatch) return leadWaitsForLine(only, nowMs, formatClockTime);
  const childWake = leadWaitsForLine(only, nowMs, formatClockTime);
  return childWake ? (only.nextWakePurpose?.trim() ? childWake : "Waiting for a chat's next check") : "Waiting for 1 chat";
}

/**
 * What the saved copy of a Lead says beside its own note (`CloudChatRowInput.restLine`): whom or what it waits for, or,
 * without a note, that it is done. Null: its note says it (`leadLineAtRest`), or its status alone (a turn that was stopped).
 */
export function leadRestLine(args: {
  hasNote: boolean;
  needsPerson: boolean;
  crewAtWork: number;
  /** {@link leadWaitsForLine}, else {@link crewWaitsForLine} */
  waitsFor: string | null;
  stopped: boolean;
}): string | null {
  if (args.needsPerson) return "Needs you";
  if (args.crewAtWork > 0) return `Waiting for ${args.crewAtWork} ${args.crewAtWork === 1 ? "chat" : "chats"}`;
  if (args.waitsFor) return args.waitsFor;
  return args.hasNote || args.stopped ? null : "Done";
}

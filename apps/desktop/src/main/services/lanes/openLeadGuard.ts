import { AdeExpectedError } from "../../../shared/expectedError";
import { isLeadSql } from "../sessions/settleLifecycleWriter";
import type { AdeDb } from "../state/kvDb";

/**
 * A lane where a Lead is open stays, whatever a cleanup rule or an automation
 * says: a Lead rests for days and still leads its crew. Open is not archived
 * and not ended (`disposed`). Only a person's own archive, free-up or delete
 * takes such a lane.
 */
const leadsInLane = (db: Pick<AdeDb, "all">, laneId: string): Array<{ id: string; status: string }> =>
  db.all(
    `select id, status from terminal_sessions where lane_id = ? and archived_at is null and ${isLeadSql("terminal_sessions")}`,
    [laneId],
  );

const isOpen = (lead: { status: string }): boolean => lead.status !== "disposed";

export const laneHasOpenLead = (db: Pick<AdeDb, "all">, laneId: string): boolean => leadsInLane(db, laneId).some(isOpen);

/** An automatic archive, free-up or delete that kept its lane. An answer, not a failure. */
export class LaneHasOpenLeadError extends AdeExpectedError {
  // No `name` of its own, as `LaneUnsavedWorkError`.
  constructor() {
    super("Kept: a Lead is open in it.", "user");
  }
}

/**
 * The check an automatic lane operation makes itself, with no await between it
 * and the step it protects: once where the teardown starts, and again right
 * before the folder goes, as the teardown takes seconds. The teardown ends the
 * lane's chats, so a Lead opened during it can read as ended by the second
 * call: only a Lead that was already ended at the first call counts as ended.
 */
export function openLeadGuard(db: Pick<AdeDb, "all">, laneId: string, automatic: boolean | undefined): () => void {
  let endedBefore: Set<string> | null = null;
  return () => {
    if (!automatic) return;
    const leads = leadsInLane(db, laneId);
    endedBefore ??= new Set(leads.filter((lead) => !isOpen(lead)).map((lead) => lead.id));
    if (leads.some((lead) => isOpen(lead) || !endedBefore?.has(lead.id))) throw new LaneHasOpenLeadError();
  };
}

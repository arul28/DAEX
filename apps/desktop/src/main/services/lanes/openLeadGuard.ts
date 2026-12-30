import { AdeExpectedError } from "../../../shared/expectedError";
import { isLeadSql } from "../sessions/settleLifecycleWriter";
import type { AdeDb } from "../state/kvDb";

/**
 * A lane where a Lead is open stays, whatever a cleanup rule or an automation
 * says: a Lead rests for days and still leads its crew. Open is not archived,
 * also when it ended: a lane's own teardown ends its chats, so an ended Lead
 * says nothing of what the person wants. Only a person's own archive, free-up
 * or delete takes such a lane.
 */
const openLeadsInLane = (db: Pick<AdeDb, "all">, laneId: string): string[] =>
  db.all<{ id: string }>(
    `select id from terminal_sessions where lane_id = ? and archived_at is null and ${isLeadSql("terminal_sessions")}`,
    [laneId],
  ).map((row) => row.id);

export const LANE_KEPT_FOR_LEAD = "Kept: a Lead is open in it.";

/** An archive, free-up or delete that kept its lane. An answer, not a failure. */
export class LaneKeptError extends AdeExpectedError {
  // No `name` of its own, as `LaneUnsavedWorkError`.
  constructor(reason: string = LANE_KEPT_FOR_LEAD) {
    super(reason, "user");
  }
}

export const laneHasOpenLead = (db: Pick<AdeDb, "all">, laneId: string): boolean => openLeadsInLane(db, laneId).length > 0;

/**
 * The check an automatic lane operation makes itself, with no await between it
 * and the step it protects: where the teardown starts, and again before each
 * thing it removes, as the teardown takes seconds.
 */
export function refuseLaneWithOpenLead(db: Pick<AdeDb, "all">, laneId: string): void {
  if (laneHasOpenLead(db, laneId)) throw new LaneKeptError();
}

/**
 * The same check for a delete, the last time inside the transaction that
 * removes the rows. A restore is newer than any delete that already runs, so
 * a delete of an archived lane, a person's own too, also stops when the lane
 * or a Lead of it came back since it started.
 */
export function laneDeleteGuard(
  db: Pick<AdeDb, "all" | "get">,
  { laneId, wasArchived, automatic }: { laneId: string; wasArchived: boolean; automatic: boolean | undefined },
): () => void {
  const openBefore = new Set(automatic ? [] : openLeadsInLane(db, laneId));
  return () => {
    if ((automatic || wasArchived) && openLeadsInLane(db, laneId).some((id) => !openBefore.has(id))) throw new LaneKeptError();
    if (!wasArchived) return;
    const lane = db.get<{ status: string }>("select status from lanes where id = ?", [laneId]);
    if (lane && lane.status !== "archived") throw new LaneKeptError("Kept: it was restored.");
  };
}

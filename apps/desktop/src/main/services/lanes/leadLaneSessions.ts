import type { AdeDb } from "../state/kvDb";
import { LaneKeptError } from "./openLeadGuard";

// The prefix is inside the random part of the lifecycle token, before its
// process marker. No other storage operation closes admission to a lane.
export const LEAD_DELETE_PREFIX = "lead-delete:";
const leadDeleteLock = `owner_kind = 'storage_lifecycle' and token glob '${LEAD_DELETE_PREFIX}*'
  and expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

// Bind the destination id in the INSERT/UPDATE itself. A delete can finish
// between a separate check and the write, and replicated tables can lack FKs.
export const laneAcceptsSessionsSql = `exists (
  select 1 from lanes dest where dest.id = ? and not exists (
    select 1 from lane_worktree_locks where lane_id = dest.id and ${leadDeleteLock}
  )
)`;

/** Called inside the merge's immediate transaction, before moving any rows. */
export function checkLaneMerge(db: AdeDb, keeper: string, duplicate: string): void {
  if (db.get(`select 1 from lane_worktree_locks where lane_id in (?, ?) and ${leadDeleteLock}`, [keeper, duplicate])) {
    throw new LaneKeptError("Wait for Delete Lead to finish before combining these lanes.");
  }
}

/** A confirmed session can leave. No other visible row may be deleted with
 * the lane. Also fence new internal rows arriving through sync after the lock. */
export function guardLeadLaneSessions(db: AdeDb, laneId: string, token: string, expected: string[]): () => void {
  const confirmed = new Set(expected);
  const internal = new Set<string>();
  let first = true;
  const verify = () => {
    if (!db.get(`select 1 from lane_worktree_locks where lane_id = ? and token = ? and ${leadDeleteLock}`, [laneId, token])) {
      throw new LaneKeptError("The lane is no longer locked. Reopen Delete Lead to check it again.");
    }
    // Same roster as Delete Lead, including archived and settled sessions.
    // Only hidden chats and attached terminals are absent from that list.
    const rows = db.all<{ id: string; hidden: number }>(
      `select s.id, (coalesce(sl.is_hidden, 0) = 1 or coalesce(s.chat_session_id, '') not in ('', s.id)) as hidden
       from terminal_sessions s left join session_spawn_lineage sl on sl.session_id = s.id
       where s.lane_id = ?`, [laneId],
    );
    for (const row of rows) {
      if (confirmed.has(row.id)) continue;
      if (first && row.hidden) internal.add(row.id);
      if (!row.hidden || !internal.has(row.id)) {
        throw new LaneKeptError("A chat or terminal joined this lane. Reopen Delete Lead to check it again.");
      }
    }
    first = false;
  };
  // A read failure must also escape best-effort teardown steps.
  const check = () => {
    try {
      verify();
    } catch (error) {
      if (error instanceof LaneKeptError) throw error;
      throw new LaneKeptError("Couldn't check the sessions in this lane. Reopen Delete Lead to try again.");
    }
  };
  check();
  return check;
}

/** The folder can be gone by the time sync delivers a chat. Keep that lane
 * out of vanished-worktree cleanup, including after a restart. A completed
 * delete or restore already clears the lane's local storage state. */
export function keepInterruptedLeadLane(db: AdeDb, laneId: string): void {
  db.run(
    `insert into local_lane_storage_state(lane_id, project_id, worktree_path, reclaim_state, updated_at)
     select id, project_id, worktree_path, 'lead_delete_interrupted', ? from lanes where id = ? and status = 'active'
     on conflict(lane_id) do update set reclaim_state = excluded.reclaim_state,
       worktree_path = excluded.worktree_path, updated_at = excluded.updated_at`,
    [new Date().toISOString(), laneId],
  );
}

export function clearInterruptedLeadDelete(db: AdeDb, laneId: string): void {
  db.run("delete from local_lane_storage_state where lane_id = ? and reclaim_state = 'lead_delete_interrupted'", [laneId]);
}

export function leadLaneMustStay(db: AdeDb, laneId: string): boolean {
  return !!db.get(
    `select 1 from lane_worktree_locks where lane_id = ? and ${leadDeleteLock}
     union all select 1 from local_lane_storage_state where lane_id = ? and reclaim_state = 'lead_delete_interrupted'`,
    [laneId, laneId],
  );
}

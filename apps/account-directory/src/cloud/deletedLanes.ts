/**
 * The 30-day undo of a deleted cloud lane, as a local lane has it
 * (`deletedLaneSnapshots.ts`). A delete keeps the saved copies of the lane's
 * work (`laneBackups.ts`), the files that git ignores too, and one row here;
 * its chats go at once unless the person kept them.
 *
 * - **Removal** for good (after 30 days, or by the person) first claims the
 *   row (`removing_at`), and takes a copy only while that claim stands for the
 *   same delete (`deleted_at`). So a restore either comes first and keeps every
 *   copy, or finds no lane to restore: never a lane with half of its work.
 * - **Restore** lists the lane again as one without a computer
 *   (`lanesWithoutComputer.ts`): its next message makes a new computer, and
 *   the work comes back there.
 * - **Limit:** the kept copies count toward the account's
 *   `CLOUD_BACKUP_MAX_ACCOUNT_BYTES`. A lane that needs the space takes it:
 *   the lane deleted first loses its copies first. So a delete never stops the
 *   saves of the lanes that are still there.
 * - Deleting the account removes everything at once (`accountDeletion.ts`).
 */

import { captureCloudWork } from "./analytics";
import { CLOUD_DELETED_LANE_KEEP_MS, CLOUD_PATHS, type CloudDeletedLane } from "./contract";
import { fail, json } from "./http";
import { deleteBackupsOfDeletedLane, sharedMainCopiesForRestore, workOfDeletedLanes } from "./laneBackups";
import { NO_COMPUTER_SQL, type CloudLaneFacts } from "./lanesWithoutComputer";
import { logCloud, reportCloudFailure, type CloudEnv } from "./store";

const LANE_ID = /^[A-Za-z0-9._:-]{1,160}$/;
/** Lanes past their time that one minute's tick removes. */
const PRUNE_PER_TICK = 10;
const LIST_LIMIT = 200;

type DeletedRow = {
  user_id: string;
  lane_id: string;
  lane_name: string;
  project_origin: string | null;
  branch_ref: string | null;
  deleted_at: number;
  removing_at: number | null;
};

export type DeletedLaneFrom = CloudLaneFacts & { userId: string; type: string; cpu: number; memoryGb: number; instanceId: string; machineKey: string | null };

const notFound = () => fail("not_found", "DAEX Cloud has no such deleted lane.", 404);

/**
 * The delete itself, as statements for one write: the copies that `where`
 * names are the deleted lane's from here on, and the lane is listed only when
 * there is such a copy. A copy with nothing committed is not one. `deletedAt`
 * names the delete: a later try of an older one changes nothing of a newer
 * one. `unless` (over ?1 user, ?2 lane, ?3 its computer) is read in the write
 * itself, and then nothing is written: the lane is there after all, so a
 * restore a moment before keeps its copies, or there is nothing left to delete.
 */
export function keepDeletedLaneStatements(env: Pick<CloudEnv, "DB">, lane: DeletedLaneFrom & { laneId: string }, where: { sql: string; binds: unknown[] }, deletedAt: number, unless = "0"): D1PreparedStatement[] {
  // The numbered binds first: those of `where` go on after them.
  let bind = 3;
  const named = where.sql.replace(/\?/g, () => `?${bind += 1}`);
  return [
    env.DB.prepare(`update cloud_lane_backups set deleted_lane_id = ?2 where user_id = ?1 and upload_id is not null and deleted_lane_id is null and not ${unless} and ${named}`)
      .bind(lane.userId, lane.laneId, lane.instanceId, ...where.binds),
    env.DB.prepare(`
      insert into cloud_deleted_lanes (user_id, lane_id, former_instance_id, lane_name, project_origin, branch_ref, type, cpu, memory_gb, former_machine_key, deleted_at)
      select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
      where not ${unless} and exists (select 1 from cloud_lane_backups where user_id = ?1 and deleted_lane_id = ?2)
      on conflict (user_id, lane_id) do update set
        lane_name = excluded.lane_name, project_origin = excluded.project_origin, branch_ref = excluded.branch_ref, type = excluded.type, cpu = excluded.cpu,
        memory_gb = excluded.memory_gb, former_instance_id = excluded.former_instance_id, former_machine_key = excluded.former_machine_key, deleted_at = excluded.deleted_at, removing_at = null
        where excluded.deleted_at > cloud_deleted_lanes.deleted_at
    `).bind(lane.userId, lane.laneId, lane.instanceId, lane.laneName ?? lane.branch ?? "Lane", lane.projectOrigin, lane.branch, lane.type, lane.cpu, lane.memoryGb, lane.machineKey, deletedAt),
  ];
}

/**
 * A lane without a computer goes to the deleted lanes, with the copies that `where` names: the statements for the one
 * write that also takes its row out of the list. In between, a restore would find the lane in both places, or in none.
 */
export async function deleteLaneWithoutComputerStatements(
  env: Pick<CloudEnv, "DB">,
  userId: string,
  laneId: string,
  where: (machineKey: string | null, projectOrigin: string | null, lane: Pick<DeletedRow, "branch_ref"> & { former_instance_id: string; former_machine_key: string | null }) => Promise<{ sql: string; binds: unknown[] }>,
  now: number,
): Promise<D1PreparedStatement[]> {
  // Its old machine key only while no computer has it.
  const row = await env.DB.prepare(`
    select l.*, exists (select 1 from cloud_computers c where c.user_id = l.user_id and c.machine_key = l.former_machine_key and c.deleted_at is null and c.mac_delete_after_save_at is null) as key_lives
    from (
      select user_id, lane_id, lane_name, project_origin, branch_ref, type, cpu, memory_gb, former_instance_id, former_machine_key from cloud_lanes_without_computer where user_id = ?1 and lane_id = ?2
      union all
      select user_id, lane_id, lane_name, lane_project_origin, lane_branch, type, cpu, memory_gb, instance_id, machine_key from cloud_computers
        where user_id = ?1 and lane_id = ?2 and deleted_at is null and mac_delete_after_save_at is not null and lane_keep_reason is not null
    ) l limit 1
  `).bind(userId, laneId).first<DeletedRow & { type: string; cpu: number; memory_gb: number; former_instance_id: string; former_machine_key: string | null; key_lives: number }>();
  if (!row) return [];
  const machineKey = row.key_lives ? null : row.former_machine_key;
  return keepDeletedLaneStatements(env, {
    userId, laneId, laneName: row.lane_name, projectOrigin: row.project_origin, branch: row.branch_ref,
    type: row.type, cpu: row.cpu, memoryGb: row.memory_gb, instanceId: row.former_instance_id, machineKey,
  }, await where(machineKey, row.project_origin, row), now, `(not ${NO_COMPUTER_SQL})`);
}

/**
 * Removes the lane's delete at `deletedAt` for good: the claim, the copies, then the row, so a removal that fails part way
 * is found again (`pruneDeletedLanes`). False when that delete is not there any more: the lane was restored, or deleted again.
 */
async function removeDeletedLane(env: CloudEnv, userId: string, laneId: string, deletedAt: number, now = Date.now()): Promise<boolean> {
  const claimed = await env.DB.prepare("update cloud_deleted_lanes set removing_at = coalesce(removing_at, ?) where user_id = ? and lane_id = ? and deleted_at = ?")
    .bind(now, userId, laneId, deletedAt).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return false;
  await deleteBackupsOfDeletedLane(env, userId, laneId, deletedAt, now);
  await env.DB.prepare("delete from cloud_deleted_lanes where user_id = ? and lane_id = ? and deleted_at = ? and removing_at is not null").bind(userId, laneId, deletedAt).run();
  return true;
}

/** The account needs space for a lane that is still there: the lane deleted first goes for good. False when none is left. */
export async function dropOldestDeletedLane(env: CloudEnv, userId: string, now = Date.now()): Promise<boolean> {
  const oldest = await env.DB.prepare("select lane_id, deleted_at from cloud_deleted_lanes where user_id = ? order by deleted_at, lane_id limit 1").bind(userId).first<DeletedRow>();
  if (!oldest) return false;
  // Restored since the read: the caller asks again, and gets the next one.
  if (await removeDeletedLane(env, userId, oldest.lane_id, oldest.deleted_at, now)) logCloud("cloud.deleted_lane_dropped", { userId, reason: "account_full" });
  return true;
}

/** From the minute cron: the lanes past their 30 days, and the removals that stopped part way. Two indexed reads when there are none. */
export async function pruneDeletedLanes(env: CloudEnv, now: number): Promise<number> {
  const [past, stopped] = await env.DB.batch<DeletedRow>([
    env.DB.prepare("select user_id, lane_id, deleted_at from cloud_deleted_lanes where deleted_at <= ? order by deleted_at limit ?").bind(now - CLOUD_DELETED_LANE_KEEP_MS, PRUNE_PER_TICK),
    env.DB.prepare("select user_id, lane_id, deleted_at from cloud_deleted_lanes where removing_at is not null and deleted_at > ? order by removing_at limit ?").bind(now - CLOUD_DELETED_LANE_KEEP_MS, PRUNE_PER_TICK),
  ]);
  const rows = [...past?.results ?? [], ...stopped?.results ?? []];
  for (const row of rows) {
    await removeDeletedLane(env, row.user_id, row.lane_id, row.deleted_at, now).catch((error: unknown) =>
      reportCloudFailure("cloud.deleted_lane_prune_failed", { message: error instanceof Error ? error.message : "unknown" }));
  }
  if (rows.length) logCloud("cloud.deleted_lanes_pruned", { count: rows.length });
  return rows.length;
}

async function list(env: CloudEnv, userId: string, now: number): Promise<Response> {
  const rows = (await env.DB.prepare("select * from cloud_deleted_lanes where user_id = ? and deleted_at > ? and removing_at is null order by deleted_at desc limit ?")
    .bind(userId, now - CLOUD_DELETED_LANE_KEEP_MS, LIST_LIMIT).all<DeletedRow>()).results ?? [];
  const work = rows.length ? await workOfDeletedLanes(env, userId, now) : new Map();
  const lanes = rows.map((row): CloudDeletedLane => ({
    laneId: row.lane_id,
    laneName: row.lane_name,
    projectOrigin: row.project_origin,
    branchRef: row.branch_ref,
    deletedAt: row.deleted_at,
    expiresAt: row.deleted_at + CLOUD_DELETED_LANE_KEEP_MS,
    ...(work.get(row.lane_id) ?? { commits: 0, files: 0, bytes: 0 }),
  }));
  return json({ lanes });
}

/**
 * The lane is back with every copy, or with none: each write holds only while the delete can still be undone (not past its
 * 30 days, no removal began). A restore whose answer got lost finds the lane back already, and says so.
 */
async function restore(env: CloudEnv, userId: string, laneId: string, now: number): Promise<Response> {
  const undoable = "select 1 from cloud_deleted_lanes u where u.user_id = ? and u.lane_id = ? and u.deleted_at > ? and u.removing_at is null";
  const its = [userId, laneId, now - CLOUD_DELETED_LANE_KEEP_MS];
  const sharedMain = await sharedMainCopiesForRestore(env, userId, laneId, now);
  const results = await env.DB.batch<{ type?: string }>([
    env.DB.prepare(`
      insert into cloud_lanes_without_computer
        (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at)
      select user_id, lane_id, lane_name, project_origin, branch_ref, 'freed', type, cpu, memory_gb, former_instance_id, former_machine_key, ?
      from cloud_deleted_lanes d where user_id = ? and lane_id = ? and exists (${undoable})
        and not exists (select 1 from cloud_computers c where c.user_id = d.user_id and c.lane_id = d.lane_id and c.deleted_at is null and c.mac_delete_after_save_at is null)
      on conflict (user_id, lane_id) do nothing
    `).bind(now, userId, laneId, ...its),
    // Readable again only with the lane back in the list, or with a computer that has it.
    env.DB.prepare(`update cloud_lane_backups set deleted_lane_id = null where user_id = ? and deleted_lane_id = ? and exists (${undoable})`).bind(userId, laneId, ...its),
    // A shared main-folder copy currently held by another non-removing deleted sibling returns to live for this restored lane.
    ...(sharedMain.length ? [env.DB.prepare(`
      update cloud_lane_backups set deleted_lane_id = null
      where user_id = ? and (machine_key || '/' || lane_id) in (select value from json_each(?))
        and deleted_lane_id is not null and exists (${undoable})
        and not exists (select 1 from cloud_deleted_lanes h where h.user_id = cloud_lane_backups.user_id and h.lane_id = cloud_lane_backups.deleted_lane_id and h.removing_at is not null)
    `).bind(userId, JSON.stringify(sharedMain), ...its)] : []),
    env.DB.prepare(`delete from cloud_delete_asks where user_id = ? and lane_id = ? and exists (${undoable})`).bind(userId, laneId, ...its),
    env.DB.prepare(`delete from cloud_lane_archives where user_id = ? and runner_lane_id = ? and exists (${undoable})`).bind(userId, laneId, ...its),
    env.DB.prepare(`delete from cloud_deleted_lanes where user_id = ? and lane_id = ? and exists (${undoable}) returning type`).bind(userId, laneId, ...its),
  ]);
  const listed = results[0];
  const taken = results[results.length - 1];
  if ((taken?.meta?.changes ?? 0) !== 1) {
    const back = await env.DB.prepare(`
      select 1 from cloud_lanes_without_computer where user_id = ?1 and lane_id = ?2
      union select 1 from cloud_computers where user_id = ?1 and lane_id = ?2 and deleted_at is null and mac_delete_after_save_at is null
    `).bind(userId, laneId).first();
    captureCloudWork(env, { user_id: userId }, "restore_listing", back ? "completed" : "held", back ? null : "not_found", now);
    return back ? json({ ok: true }) : notFound();
  }
  captureCloudWork(env, { user_id: userId, type: taken?.results?.[0]?.type }, "restore_listing", "completed", null, now);
  logCloud("cloud.deleted_lane_restored", { userId, listed: (listed?.meta?.changes ?? 0) === 1 });
  return json({ ok: true });
}

/** `/cloud/lanes/deleted[/:lane[/restore]]`. */
export async function routeDeletedLanes(request: Request, path: string, env: CloudEnv, userId: string, now: number): Promise<Response> {
  const [rawId, action, ...more] = path.slice(CLOUD_PATHS.deletedLanes.length).split("/").filter(Boolean);
  if (!rawId) return request.method === "GET" ? list(env, userId, now) : notFound();
  let laneId = "";
  try {
    laneId = decodeURIComponent(rawId);
  } catch {
    // Not an id: refused below.
  }
  if (!LANE_ID.test(laneId) || more.length > 0) return notFound();
  if (action === "restore" && request.method === "POST") return restore(env, userId, laneId, now).catch((error: unknown) => {
    captureCloudWork(env, { user_id: userId }, "restore_listing", "failed", "exception", now);
    throw error;
  });
  if (action || request.method !== "DELETE") return notFound();
  const row = await env.DB.prepare("select deleted_at from cloud_deleted_lanes where user_id = ? and lane_id = ?").bind(userId, laneId).first<DeletedRow>();
  if (!row || !await removeDeletedLane(env, userId, laneId, row.deleted_at, now)) return notFound();
  logCloud("cloud.deleted_lane_removed", { userId });
  return json({ ok: true });
}

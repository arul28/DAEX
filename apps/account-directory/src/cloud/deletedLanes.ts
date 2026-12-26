/**
 * The 30-day undo of a deleted cloud lane, as a local lane has it
 * (`deletedLaneSnapshots.ts`). A delete keeps the saved copies of the lane's
 * work (`laneBackups.ts`) and one row here; its chats go at once unless the
 * person kept them, and so do its copies of files that git ignores.
 *
 * - **Restore** lists the lane again as one without a computer
 *   (`lanesWithoutComputer.ts`): its next message makes a new computer, and
 *   the work comes back there.
 * - **Limit:** the kept copies count toward the account's
 *   `CLOUD_BACKUP_MAX_ACCOUNT_BYTES`. A lane that needs the space takes it:
 *   the lane deleted first loses its copies first. So a delete never stops the
 *   saves of the lanes that are still there.
 * - Deleting the account removes everything at once (`accountDeletion.ts`).
 */

import { CLOUD_DELETED_LANE_KEEP_MS, CLOUD_PATHS, type CloudDeletedLane } from "./contract";
import { fail, json } from "./http";
import { deleteBackupsOfDeletedLane, keepBackupsOfDeletedLane, workOfDeletedLanes } from "./laneBackups";
import type { CloudLaneFacts } from "./lanesWithoutComputer";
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
};

export type DeletedLaneFrom = CloudLaneFacts & { userId: string; type: string; cpu: number; memoryGb: number; instanceId: string; machineKey: string | null };

const notFound = () => fail("not_found", "DAEX Cloud has no such deleted lane.", 404);

/**
 * The delete itself, as statements for one write: the copies that `where`
 * names are the deleted lane's from here on, and the lane is listed only when
 * there is such a copy. A copy with nothing committed is not one.
 */
export function keepDeletedLaneStatements(env: Pick<CloudEnv, "DB">, lane: DeletedLaneFrom & { laneId: string }, where: { sql: string; binds: unknown[] }, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(`update cloud_lane_backups set deleted_lane_id = ? where user_id = ? and upload_id is not null and deleted_lane_id is null and ${where.sql}`)
      .bind(lane.laneId, lane.userId, ...where.binds),
    env.DB.prepare(`
      insert into cloud_deleted_lanes (user_id, lane_id, lane_name, project_origin, branch_ref, type, cpu, memory_gb, former_instance_id, former_machine_key, deleted_at)
      select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
      where exists (select 1 from cloud_lane_backups where user_id = ?1 and deleted_lane_id = ?2)
      on conflict (user_id, lane_id) do update set
        lane_name = excluded.lane_name, project_origin = excluded.project_origin, branch_ref = excluded.branch_ref, type = excluded.type, cpu = excluded.cpu,
        memory_gb = excluded.memory_gb, former_instance_id = excluded.former_instance_id, former_machine_key = excluded.former_machine_key, deleted_at = excluded.deleted_at
    `).bind(lane.userId, lane.laneId, lane.laneName ?? lane.branch ?? "Lane", lane.projectOrigin, lane.branch, lane.type, lane.cpu, lane.memoryGb, lane.instanceId, lane.machineKey, now),
  ];
}

/** The person deleted a lane that had no computer any more: its saved work is kept as for one that had, from what its row says. */
export async function keepForgottenLaneBackups(env: CloudEnv, userId: string, laneId: string): Promise<void> {
  const row = await env.DB.prepare(`
    select l.*, exists (select 1 from cloud_computers c where c.user_id = l.user_id and c.machine_key = l.former_machine_key and c.deleted_at is null) as key_lives
    from cloud_lanes_without_computer l where l.user_id = ? and l.lane_id = ?
  `).bind(userId, laneId).first<DeletedRow & { type: string; cpu: number; memory_gb: number; former_instance_id: string; former_machine_key: string | null; key_lives: number }>();
  await keepBackupsOfDeletedLane(env, {
    userId, laneId, laneName: row?.lane_name ?? null, projectOrigin: row?.project_origin ?? null, branch: row?.branch_ref ?? null,
    type: row?.type ?? "default", cpu: row?.cpu ?? 0, memoryGb: row?.memory_gb ?? 0, instanceId: row?.former_instance_id ?? "", machineKey: row && !row.key_lives ? row.former_machine_key : null,
  });
}

/** The copies first, then the row: a remove that fails part way is found again. */
async function removeDeletedLane(env: CloudEnv, userId: string, laneId: string): Promise<void> {
  await deleteBackupsOfDeletedLane(env, userId, laneId);
  await env.DB.prepare("delete from cloud_deleted_lanes where user_id = ? and lane_id = ?").bind(userId, laneId).run();
}

/** The account needs space for a lane that is still there: the lane deleted first goes for good. False when none is left. */
export async function dropOldestDeletedLane(env: CloudEnv, userId: string): Promise<boolean> {
  const oldest = await env.DB.prepare("select lane_id from cloud_deleted_lanes where user_id = ? order by deleted_at, lane_id limit 1").bind(userId).first<{ lane_id: string }>();
  if (!oldest) return false;
  await removeDeletedLane(env, userId, oldest.lane_id);
  logCloud("cloud.deleted_lane_dropped", { userId, reason: "account_full" });
  return true;
}

/** From the minute cron: the lanes past their 30 days. One indexed read when there are none. */
export async function pruneDeletedLanes(env: CloudEnv, now: number): Promise<number> {
  const rows = (await env.DB.prepare("select user_id, lane_id from cloud_deleted_lanes where deleted_at <= ? order by deleted_at limit ?")
    .bind(now - CLOUD_DELETED_LANE_KEEP_MS, PRUNE_PER_TICK).all<DeletedRow>()).results ?? [];
  for (const row of rows) {
    await removeDeletedLane(env, row.user_id, row.lane_id).catch((error: unknown) =>
      reportCloudFailure("cloud.deleted_lane_prune_failed", { message: error instanceof Error ? error.message : "unknown" }));
  }
  if (rows.length) logCloud("cloud.deleted_lanes_pruned", { count: rows.length });
  return rows.length;
}

async function list(env: CloudEnv, userId: string, now: number): Promise<Response> {
  const rows = (await env.DB.prepare("select * from cloud_deleted_lanes where user_id = ? and deleted_at > ? order by deleted_at desc limit ?")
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

async function restore(env: CloudEnv, userId: string, laneId: string, now: number): Promise<Response> {
  const [listed] = await env.DB.batch([
    env.DB.prepare(`
      insert into cloud_lanes_without_computer
        (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at)
      select user_id, lane_id, lane_name, project_origin, branch_ref, 'freed', type, cpu, memory_gb, former_instance_id, former_machine_key, ?
      from cloud_deleted_lanes d where user_id = ? and lane_id = ?
        and not exists (select 1 from cloud_computers c where c.user_id = d.user_id and c.lane_id = d.lane_id and c.deleted_at is null)
      on conflict (user_id, lane_id) do nothing
    `).bind(now, userId, laneId),
    // Readable again only with the lane back in the list, or with a computer that has it.
    env.DB.prepare("update cloud_lane_backups set deleted_lane_id = null where user_id = ? and deleted_lane_id = ?").bind(userId, laneId),
    env.DB.prepare("delete from cloud_deleted_lanes where user_id = ? and lane_id = ?").bind(userId, laneId),
  ]);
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
  const row = await env.DB.prepare("select 1 from cloud_deleted_lanes where user_id = ? and lane_id = ?").bind(userId, laneId).first();
  if (!row) return notFound();
  if (action === "restore" && request.method === "POST") return restore(env, userId, laneId, now);
  if (action || request.method !== "DELETE") return notFound();
  await removeDeletedLane(env, userId, laneId);
  logCloud("cloud.deleted_lane_removed", { userId });
  return json({ ok: true });
}

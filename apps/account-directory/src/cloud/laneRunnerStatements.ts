import type { CloudDb } from "./store";

/** A release is part of the same write as forgetting a kept lane. A late
 * cleanup of a former computer must never target a restored or moved lane. */
export function laneRunnerReleaseStatements(
  env: CloudDb, userId: string, laneId: string, now: number,
  owner: "local" | "kept" | { deletedComputerId: string },
): D1PreparedStatement[] {
  const guard = owner === "local" ? "" : `
    and not exists (select 1 from cloud_computers live where live.user_id = ? and live.lane_id = ?
      and live.deleted_at is null and live.mac_delete_after_save_at is null and live.instance_id <> ?)
    and ${owner === "kept" ? "" : "not"} exists (
      select 1 from cloud_lanes_without_computer kept where kept.user_id = ? and kept.lane_id = ?)`;
  const args = owner === "local" ? [] : [userId, laneId, owner === "kept" ? "" : owner.deletedComputerId, userId, laneId];
  return [
    env.DB.prepare(`
      update cloud_launches set state = 'cancelled', approval_url = null, sign_in_json = null, updated_at = ?
      where user_id = ? and kind = 'runner' and runner_lane_id = ? and state not in ('done', 'cancelled', 'failed')
        ${guard}
    `).bind(now, userId, laneId, ...args),
    env.DB.prepare(`delete from cloud_lane_archives where user_id = ? and runner_lane_id = ? ${guard}`).bind(userId, laneId, ...args),
    env.DB.prepare(`
    insert into cloud_delete_asks (instance_id, user_id, lane_id, chat_id, next_at)
    select r.instance_id, r.user_id, ?, null, ?
    from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and r.lane_id = ? and coalesce(r.lane_id, '') <> ''
      and c.deleted_at is null and c.mac_delete_after_save_at is null
      and c.instance_id not like 'pending:%'
      ${guard}
    on conflict (instance_id) do update set
      user_id = excluded.user_id, lane_id = excluded.lane_id, chat_id = null, next_at = excluded.next_at
    where cloud_delete_asks.asked_at is null and cloud_delete_asks.chat_id is null
      and (cloud_delete_asks.lane_id is null or cloud_delete_asks.lane_id = excluded.lane_id)
    `).bind(laneId, now, userId, laneId, ...args),
  ];
}

/** A parent backup report and the archive decision it records are one D1
 * transaction. A former parent or stale report cannot archive a new runner. */
export function laneRunnerArchiveStatement(
  env: CloudDb, userId: string, laneId: string, archived: boolean, now: number,
  parent?: { instanceId: string; reportId: string },
): D1PreparedStatement {
  const guard = !parent ? "" : `and exists (
    select 1 from cloud_computers p
    where p.instance_id = ? and p.user_id = ? and p.lane_id = ? and p.backup_report_id = ?
      and p.deleted_at is null and p.mac_delete_after_save_at is null
      and ${archived ? "" : "not"} exists (select 1 from cloud_lane_archives a
        where a.instance_id = p.instance_id and a.lane_id = p.lane_id)
  )`;
  const params = parent ? [parent.instanceId, userId, laneId, parent.reportId] : [];
  if (!archived) {
    return env.DB.prepare(`delete from cloud_lane_archives where user_id = ? and lane_id = '' and runner_lane_id = ? ${guard}`)
      .bind(userId, laneId, ...params);
  }
  return env.DB.prepare(`
    insert into cloud_lane_archives (instance_id, user_id, lane_id, report_id, archived_at, asked, next_at, runner_lane_id)
    select r.instance_id, r.user_id, '', '', ?, 0, ?, ?
    from cloud_chat_runners r
    join cloud_computers c on c.instance_id = r.instance_id and c.user_id = r.user_id
    where r.user_id = ? and r.lane_id = ? and coalesce(r.lane_id, '') <> ''
      and c.deleted_at is null and c.mac_delete_after_save_at is null
      and c.instance_id not like 'pending:%'
      ${guard}
    on conflict (instance_id) do update set
      user_id = excluded.user_id, lane_id = excluded.lane_id, report_id = '', archived_at = excluded.archived_at,
      asked = 0, next_at = excluded.next_at, runner_lane_id = excluded.runner_lane_id
    where cloud_lane_archives.lane_id = '' and cloud_lane_archives.runner_lane_id = excluded.runner_lane_id
  `).bind(now, now, laneId, userId, laneId, ...params);
}

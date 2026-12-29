/**
 * Move fencing for borrowed (chat- or lane-owned) DAEX Cloud runners.
 *
 * A server move creates the replacement computer with the next runner
 * generation (`createComputer`/`reserveComputer` in `routes.ts`). Until that
 * move settles, and while a failed move's undo runs or a runner restarts,
 * neither end of the move may stand in for a live runner on ensure. Once a
 * move ends, only the side it kept keeps its runner link: the retired link is
 * removed in the same write that ends the move (`moves.ts`).
 */

import type { CloudDb, CloudEnv, ComputerRow } from "./store";

/** The response when a borrowed runner is moving, restarting or undoing a failed move. */
export const RUNNER_MOVE_BUSY_MESSAGE = "This computer is in the middle of a move. Try again when the move is done.";

/**
 * SQL: the `cloud_computers` row `alias` is not fenced for runner reuse.
 * Fenced means: restarting, either end of a live app move (`moving_from`), or
 * either end of a live or undo-phase server move (the target may still only
 * be a launch's pending reservation, matched by `request_id`). `failed` and
 * `cancelled` jobs still fence while their `undo` step runs.
 */
export const runnerNotFencedSql = (alias: string): string => `(
  coalesce(${alias}.status, '') <> 'restarting'
  and not exists (select 1 from cloud_computers mt where mt.user_id = ${alias}.user_id
    and mt.moving_from = ${alias}.instance_id and mt.deleted_at is null)
  and not exists (select 1 from cloud_computers ms where ms.user_id = ${alias}.user_id
    and ms.instance_id = ${alias}.moving_from and ms.deleted_at is null)
  and not exists (select 1 from cloud_jobs jm where jm.user_id = ${alias}.user_id and jm.kind = 'move'
    and (jm.state not in ('done', 'failed', 'cancelled') or jm.step = 'undo')
    and (
      jm.source_instance_id = ${alias}.instance_id
      or jm.target_instance_id = ${alias}.instance_id
      or (jm.target_launch_id is not null and jm.target_launch_id = ${alias}.request_id)
      or exists (select 1 from cloud_computers mjt where mjt.user_id = jm.user_id
        and mjt.request_id = jm.target_launch_id and mjt.instance_id = ${alias}.instance_id)
    ))
)`;

/** Whether this owner has any runner of `os` on either end of a live move, restart or failed move's undo. */
export async function runnerOwnerFenced(
  env: CloudDb,
  userId: string,
  owner: { chatId: string; laneId?: string | null },
  os: "mac" | "linux",
): Promise<boolean> {
  const laneId = owner.laneId ?? null;
  const ownerSql = laneId ? "rr.lane_id = ?" : "rr.lane_id is null and rr.chat_id = ?";
  const row = await env.DB.prepare(`
    select 1 as fenced from cloud_chat_runners rr
    join cloud_computers c on c.instance_id = rr.instance_id and c.user_id = rr.user_id
    where rr.user_id = ? and ${ownerSql}
      and c.deleted_at is null and c.mac_delete_after_save_at is null
      and ((? = 'mac' and c.type = 'mac') or (? = 'linux' and c.type <> 'mac'))
      and not ${runnerNotFencedSql("c")}
    limit 1
  `).bind(userId, laneId ?? owner.chatId, os, os).first<{ fenced: number }>();
  return row != null;
}

/** Retires the old runner link once the move's target is the active computer (done, kept target, or source kept only as a plain computer). */
export const retireRunnerSourceLinkStatement = (
  env: Pick<CloudEnv, "DB">,
  job: Pick<{ user_id: string; source_instance_id: string | null }, "user_id" | "source_instance_id">,
): D1PreparedStatement =>
  env.DB.prepare("delete from cloud_chat_runners where user_id = ? and instance_id = ?").bind(job.user_id, job.source_instance_id ?? "");

/**
 * Retires the new computer's runner link when an undo keeps the source as the
 * lane's runner (or gives up with both computers alive and the source active).
 * Matches a pending reservation's link by the target launch's request id too.
 */
export const retireRunnerTargetLinkStatement = (
  env: Pick<CloudEnv, "DB">,
  job: Pick<{ user_id: string; target_instance_id: string | null; target_launch_id: string | null }, "user_id" | "target_instance_id" | "target_launch_id">,
): D1PreparedStatement =>
  env.DB.prepare(`
    delete from cloud_chat_runners
    where user_id = ?1
      and (
        (?2 is not null and instance_id = ?2)
        or (?3 is not null and exists (
          select 1 from cloud_computers c where c.user_id = ?1 and c.request_id = ?3 and c.instance_id = cloud_chat_runners.instance_id
        ))
      )
  `).bind(job.user_id, job.target_instance_id ?? null, job.target_launch_id ?? null);

/** Exported only for tests' row typing: the fields these helpers read from a computer row. */
export type RunnerMoveComputerFields = Pick<ComputerRow, "user_id" | "instance_id" | "status" | "moving_from" | "request_id">;

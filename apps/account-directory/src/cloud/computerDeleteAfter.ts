import { deleteSavedChatsForLaneEverywhere, deleteSavedDataForMachine } from "./chats";
import { deleteBackupsWithComputer, type DeletedComputer, type DeletedComputerFacts } from "./laneBackups";
import { deleteMentionSnapshotsForMachineStatement } from "./mentionSnapshots";
import { releaseBorrowedComputersForDeletedComputer, type RunnerReleaseRuntime } from "./runnerComputers";
import type { CloudProvider } from "./provider";
import { parseJsonColumn, replacedAt, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

/** Another live, unmarked computer of the same account holding this `machine_key` or `lane_id`. */
function liveOtherComputerStatement(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id">,
  column: "machine_key" | "lane_id",
  value: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `select 1 from cloud_computers where user_id = ? and ${column} = ? and instance_id <> ? and deleted_at is null and mac_delete_after_save_at is null limit 1`,
  ).bind(computer.user_id, value, computer.instance_id);
}

/** `replaced`: a size change or a move ended with this delete, and the computer that took its place has its files. */
export type AfterDeleteOptions = { keepChats?: boolean; keepBackups?: boolean; botDeleted?: boolean; replaced?: boolean };

/** What a computer delete keeps or purges, from its reason and any explicit flags on the request or mark. */
export function afterDeleteOptionsFor(
  reason: string | null | undefined,
  explicit: { keepChats?: unknown; keepBackups?: unknown; botDeleted?: unknown } = {},
): AfterDeleteOptions {
  // An app's own cleanup of a computer it made: nobody said that the work on one that was used may go.
  const cleanup = reason === "cleanup" || reason === "create_failed";
  const keepChats = explicit.keepChats === true || reason === "moved" || reason === "bot_moved" || cleanup;
  const keepBackups = explicit.keepBackups === true || reason === "bot_moved" || cleanup;
  const botDeleted = !keepChats && !keepBackups && (explicit.botDeleted === true || reason === "bot_deleted");
  return {
    ...(keepChats ? { keepChats: true } : {}),
    ...(keepBackups ? { keepBackups: true } : {}),
    ...(botDeleted ? { botDeleted: true } : {}),
    ...(reason === "moved" ? { replaced: true } : {}),
  };
}

/**
 * What a delete that keeps no lane does once the computer is gone. The
 * backups made on it (and the lane's own when the person deleted the lane:
 * `personDeletedLane`) are kept 30 days for the undo, unless `keepBackups`
 * keeps them as they are or a replaced computer's go
 * (`deleteBackupsWithComputer`). These go: its saved chats, CLI/shell copies, fork capsules, Git summaries and `@` menus (unless
 * `keepChats` asked to keep its saved chats readable), when the person
 * deleted the lane any earlier computer's saved copies of that lane too, and
 * when a launched scout was deleted (`botDeleted`) any earlier deleted
 * launched computers' kept chats for that same scout. Runs once,
 * after the provider's delete: right after it (`handleDelete`), or, for a
 * DAEX Cloud Mac whose delete waited on NoMac, after the sweep's delete
 * (`deleteOwedComputers`). True when every step went; a failed backup,
 * saved-data, menu or earlier-scout delete is reported and answers false, so
 * the sweep tries again.
 */
export async function afterComputerDeleted(
  env: CloudEnv,
  computer: DeletedComputer & DeletedComputerFacts,
  personDeletedLane: boolean,
  options: AfterDeleteOptions = {},
  runtime?: RunnerReleaseRuntime,
): Promise<boolean> {
  // Only the person's delete takes the lane's backups. A failed create, a cancelled
  // launch, a move or a cleanup also keeps no lane, but the backup may be the lane's only copy.
  const replaced = options.replaced === true && await replacedAt(env, computer) != null;
  const backupsOk = options.keepBackups || await deleteBackupsOrReport(env, computer, { personDeletedLane, replaced });
  let dataOk = true;
  if (!options.keepChats) {
    // Release borrowed computers of chats that lived here BEFORE deleting saved copies;
    // if finding/marking fails, keep the saved copies so `finishAfterSteps` retries cleanly.
    const runnersOk = await releaseBorrowedComputersForDeletedComputer(env, computer, personDeletedLane, runtime);
    dataOk = runnersOk && await deleteSavedDataWithComputer(env, computer, personDeletedLane);
  }
  // The @ menu it saved lists its lane's files: it goes with a delete that keeps no lane.
  const menusOk = computer.machine_key ? await deleteMenusWithComputer(env, computer) : true;
  // When a launched scout is deleted, what earlier `bot_moved` launched computers of the same scout kept goes as well:
  // the saved chats now, the backups to the undo's 30 days (never legacy `ade_cto_home` rows).
  const earlierOk = options.botDeleted && !options.keepChats && !options.keepBackups
    ? await deleteEarlierScoutComputersData(env, computer, runtime)
    : true;
  return backupsOk && dataOk && menusOk && earlierOk;
}

async function deleteBackupsOrReport(
  env: CloudEnv,
  computer: DeletedComputer & DeletedComputerFacts,
  which: { personDeletedLane?: boolean; replaced?: boolean },
): Promise<boolean> {
  try {
    await deleteBackupsWithComputer(env, computer, which);
    return true;
  } catch (error) {
    reportCloudFailure("cloud.backup_delete_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    return false;
  }
}

/**
 * Purges saved data and `@` menus kept for an already-deleted computer (unless
 * another live computer shares its `machine_key`), and gives back what its
 * chats borrowed first: their saved copies are how it is found. Its backups go
 * to the undo's 30 days. Never throws: returns false when any step fails so a later sweep retries.
 */
export async function purgeDeletedComputerSavedData(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">,
  runtime?: RunnerReleaseRuntime,
): Promise<boolean> {
  let ok = await deleteBackupsOrReport(env, computer, {});
  if (!await releaseBorrowedComputersForDeletedComputer(env, computer, false, runtime)
    || !await deleteSavedDataWithComputer(env, computer, false)) ok = false;
  if (!await deleteMenusWithComputer(env, computer)) ok = false;
  return ok;
}

/**
 * Purges saved chats and `@` menus (and moves the backups to the undo) kept on earlier deleted launched
 * computers of the same scout when that scout is deleted (`bot_deleted`).
 * Never touches legacy `ade_cto_home` computers (`launched = 0`), one a move
 * left behind (`unlinked_at`: the cron's own look, `runBotComputerReleases`,
 * decides on that one) or any `machine_key` still shared by a live computer.
 * Never throws.
 */
async function deleteEarlierScoutComputersData(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key">,
  runtime?: RunnerReleaseRuntime,
): Promise<boolean> {
  try {
    const link = await env.DB.prepare(
      "select bot_id from cloud_bot_computers where instance_id = ? and user_id = ? and launched = 1 and unlinked_at is null",
    ).bind(computer.instance_id, computer.user_id).first<{ bot_id: string }>();
    if (!link) return true;
    const earlier = (await env.DB.prepare(`
      select c.instance_id, c.machine_key, c.lane_id
      from cloud_bot_computers b
      join cloud_computers c on c.instance_id = b.instance_id and c.user_id = b.user_id
      where b.user_id = ? and b.bot_id = ? and b.launched = 1 and b.unlinked_at is null
        and c.instance_id <> ? and c.deleted_at is not null and c.machine_key is not null
    `).bind(computer.user_id, link.bot_id, computer.instance_id).all<Pick<ComputerRow, "instance_id" | "machine_key" | "lane_id">>()).results ?? [];
    // `computer.machine_key` was already cleaned up by `afterComputerDeleted` above.
    const seenKeys = new Set<string>(computer.machine_key ? [computer.machine_key.toLowerCase()] : []);
    let ok = true;
    for (const prior of earlier) {
      if (!prior.machine_key) continue;
      const key = prior.machine_key.toLowerCase();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const target = { user_id: computer.user_id, instance_id: prior.instance_id, machine_key: prior.machine_key, lane_id: prior.lane_id };
      if (!await purgeDeletedComputerSavedData(env, target, runtime)) ok = false;
    }
    return ok;
  } catch (error) {
    reportCloudFailure("cloud.earlier_scout_data_delete_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    return false;
  }
}

/**
 * Deletes the deleted computer's saved chats, CLI/shell copies, capsules and Git
 * summaries unless another live computer shares its machine key (what went
 * along to one that took its place stays, as after any size change), and when
 * the person deleted its lane (and no live computer or kept lane still holds that
 * lane), every earlier computer's copies of that lane too (`@` menus wait for
 * `deleteMenusWithComputer`). Never throws: false when a step failed so the
 * sweep tries again.
 */
export async function deleteSavedDataWithComputer(
  env: CloudEnv,
  computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">,
  personDeletedLane: boolean,
): Promise<boolean> {
  try {
    if (computer.machine_key) {
      const shared = await liveOtherComputerStatement(env, computer, "machine_key", computer.machine_key).first();
      if (!shared) {
        await deleteSavedDataForMachine(env, computer.user_id, computer.machine_key, await replacedAt(env, computer));
      }
    }
    if (personDeletedLane && computer.lane_id) {
      const [liveLane, keptLane] = await Promise.all([
        liveOtherComputerStatement(env, computer, "lane_id", computer.lane_id).first(),
        env.DB.prepare(
          "select 1 from cloud_lanes_without_computer where user_id = ? and lane_id = ? limit 1",
        ).bind(computer.user_id, computer.lane_id).first(),
      ]);
      if (!liveLane && !keptLane) {
        await deleteSavedChatsForLaneEverywhere(env, computer.user_id, computer.lane_id, null, {
          allowMissingBucket: true,
          includeMentionSnapshots: false,
        });
      }
    }
    return true;
  } catch (error) {
    reportCloudFailure("cloud.saved_data_delete_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    return false;
  }
}

/** A deleted computer's saved @ menus, unless another live computer answers to its machine key. Never throws: false when it failed. */
async function deleteMenusWithComputer(env: CloudEnv, computer: Pick<ComputerRow, "user_id" | "instance_id" | "machine_key">): Promise<boolean> {
  if (!computer.machine_key) return true;
  try {
    const liveOther = await liveOtherComputerStatement(env, computer, "machine_key", computer.machine_key).first();
    if (!liveOther) await deleteMentionSnapshotsForMachineStatement(env, computer.user_id, computer.machine_key).run();
    return true;
  } catch (error) {
    reportCloudFailure("cloud.mention_snapshot_delete_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    return false;
  }
}

/** Failed tries of a deleted computer's after-steps between reports (one a tick, after the first). */
const AFTER_STEPS_REPORT_EVERY = 60;

/** A delete's after-steps, as its mark keeps them (`MacDeleteAfterSave.after`), read loosely. */
export type AfterSteps = { personDeletedLane?: unknown; laneId?: unknown; machineKey?: unknown; keepChats?: unknown; keepBackups?: unknown; botDeleted?: unknown; laneName?: unknown; laneOrigin?: unknown; laneBranch?: unknown };

/**
 * Records a retry mark on an already-closed computer row (`deleted_at is not null`)
 * before `afterComputerDeleted` runs. When that doesn't finish (its request is
 * cut off, or a transient D1 or R2 error deleting saved chats or `@` menus),
 * `finishAfterSteps` retries it on later cron ticks without re-invoking the
 * provider's delete. When it does, `dropAfterDeleteRetry` takes the mark off.
 */
export async function scheduleAfterDeleteRetry(
  env: CloudEnv,
  computer: Pick<ComputerRow, "instance_id" | "user_id">,
  after: { personDeletedLane: boolean; laneId: string | null; machineKey: string | null } & AfterDeleteOptions,
  now: number,
  reason?: string,
): Promise<void> {
  await env.DB.prepare(`
    update cloud_computers
    set mac_delete_after_save_at = coalesce(mac_delete_after_save_at, ?),
        mac_delete_after_save_json = ?
    where instance_id = ? and user_id = ? and deleted_at is not null
  `).bind(now, JSON.stringify({ ...(reason ? { reason } : {}), after }), computer.instance_id, computer.user_id).run();
}

export async function dropAfterDeleteRetry(env: CloudEnv, computer: Pick<ComputerRow, "instance_id">, now: number): Promise<void> {
  await env.DB.prepare("update cloud_computers set mac_delete_after_save_at = null, mac_delete_after_save_json = null where instance_id = ? and deleted_at is not null and mac_delete_after_save_at = ?")
    .bind(computer.instance_id, now).run()
    .catch((error: unknown) => reportCloudFailure("cloud.after_delete_retry_drop_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.name : "unknown" }));
}

/** Merges facts into a marked computer's mark (`mac_delete_after_save_json`). */
export async function setMarkFacts(env: CloudEnv, computer: Pick<ComputerRow, "instance_id" | "mac_delete_after_save_at">, facts: Record<string, unknown>): Promise<void> {
  await env.DB.prepare(`
    update cloud_computers set mac_delete_after_save_json = json_patch(case when json_valid(mac_delete_after_save_json) then mac_delete_after_save_json else '{}' end, ?)
    where instance_id = ? and mac_delete_after_save_at = ?
  `).bind(JSON.stringify(facts), computer.instance_id, computer.mac_delete_after_save_at ?? null).run();
}

/**
 * What a delete runs once its marked computer is gone (`afterComputerDeleted`), held in the closed row's mark until it
 * ran: `afterDone` then. A failure stays for the next tick (`finishAfterSteps`), reported on the first and every
 * `AFTER_STEPS_REPORT_EVERY` more. Never throws.
 */
export async function runAfterSteps(env: CloudEnv, provider: CloudProvider, computer: ComputerRow, after: AfterSteps, now: number, reason?: unknown): Promise<void> {
  try {
    // The lane and key as at the delete: the close clears the row's lane.
    const text = (value: unknown, fallback: string | null | undefined) => (typeof value === "string" ? value : fallback ?? null);
    // Legacy non-Mac retry marks (`scheduleAfterDeleteRetry`) stored `{ after }` without `reason`;
    // fall back to the computer's earliest delete-log reason so pre-deploy `bot_moved`/`moved` retries keep their data.
    let effectiveReason = typeof reason === "string" ? reason : null;
    if (effectiveReason == null && (after.keepChats !== true || after.keepBackups !== true)) {
      const logged = await env.DB.prepare(
        "select reason from cloud_delete_log where user_id = ? and instance_id = ? order by created_at asc limit 1",
      ).bind(computer.user_id, computer.instance_id).first<{ reason: string }>();
      effectiveReason = logged?.reason ?? null;
    }
    const finished = await afterComputerDeleted(
      env,
      {
        ...computer, lane_id: text(after.laneId, computer.lane_id), machine_key: text(after.machineKey, computer.machine_key),
        lane_name: text(after.laneName, computer.lane_name), lane_project_origin: text(after.laneOrigin, computer.lane_project_origin), lane_branch: text(after.laneBranch, computer.lane_branch),
      },
      after.personDeletedLane === true,
      afterDeleteOptionsFor(effectiveReason, after),
      { provider, now },
    );
    // Done only when every step went: a step that failed is tried again at the next tick.
    if (!finished) throw new Error("A step after the delete didn't finish.");
    await setMarkFacts(env, computer, { afterDone: true });
  } catch (error) {
    const prior = parseJsonColumn<{ afterTries?: unknown } | null>(computer.mac_delete_after_save_json ?? null, null, { launchId: computer.instance_id, column: "mac_delete_after_save_json" });
    const afterTries = (typeof prior?.afterTries === "number" ? prior.afterTries : 0) + 1;
    await setMarkFacts(env, computer, { afterTries, afterTriedAt: now }).catch(() => undefined);
    if (afterTries === 1 || afterTries % AFTER_STEPS_REPORT_EVERY === 0) {
      reportCloudFailure("cloud.mac_delete_after_steps_failed", { instanceId: computer.instance_id, tries: afterTries, message: error instanceof Error ? error.name : "unknown" });
    }
  }
}

/** One fact of a marked computer's `mac_delete_after_save_json`, in SQL. `path` is code, never input. */
export const markSql = (path: `$.${string}`): string =>
  `case when json_valid(mac_delete_after_save_json) then json_extract(mac_delete_after_save_json, '${path}') end`;

/**
 * Deleted computers whose after-steps (`runAfterSteps`) haven't run to the end: tried again, a share of the tick, the
 * longest waiting first (by the last try, else the mark), so rows that keep failing never hold the rest back.
 */
export async function finishAfterSteps(env: CloudEnv, provider: CloudProvider, now: number, limit: number): Promise<void> {
  const rows = (await env.DB.prepare(`
    select * from cloud_computers where deleted_at is not null and mac_delete_after_save_at is not null
      and ${markSql("$.after")} is not null and ${markSql("$.afterDone")} is null
    order by coalesce(${markSql("$.afterTriedAt")}, mac_delete_after_save_at) limit ?
  `).bind(limit).all<ComputerRow>()).results ?? [];
  for (const computer of rows) {
    const why = parseJsonColumn<{ after?: AfterSteps; reason?: unknown } | null>(computer.mac_delete_after_save_json ?? null, null, { launchId: computer.instance_id, column: "mac_delete_after_save_json" });
    await runAfterSteps(env, provider, computer, why?.after ?? {}, now, why?.reason);
  }
}

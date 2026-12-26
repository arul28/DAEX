/**
 * An archived cloud lane keeps no computer. Its computer goes once it rests
 * with everything saved (`laneBackups.ts`), and the lane stays as an archived
 * lane without a computer (`cloud_lanes_without_computer.archived_at`), with its
 * chats. A new message on the lane, or Unarchive and a message, makes a new
 * computer with the work, as for every lane without one.
 *
 * - The brain says that its lane is archived with each backup report
 *   (`CloudBackupReport.archivedAt`): one row in `cloud_lane_archives`. The last
 *   report before a rest names the save that the computer may go with
 *   (`allSaved`). A report after an unarchive removes the row.
 * - A lane whose computer sleeps already is archived or unarchived here, with no
 *   wake (`routeLaneArchive`). Its brain asks for it at its next wake, before
 *   any message, and at each save (`routeLaneArchiveAsks`, `asked`), and does the
 *   same there.
 * - A computer that an archived chat borrowed goes too (`archiveRunners`), but
 *   only with no saved work at all: it has no lane that could get it back.
 * - A computer whose chat was deleted goes too, once its work is saved
 *   (`deleteReleased`): its saved work is kept for the undo.
 * - Nothing goes while anything is in doubt: a save that failed or didn't fit,
 *   or that left out a chat or the files git ignores, another lane in use there,
 *   a start since the save, a message or a timed wake-up that waits for this
 *   computer, a move or an update. The computer then stays asleep, and the next
 *   save tries again.
 */

import { isCloudBlocked } from "./blocks";
import { fail, json, readJson, UNREADABLE_REQUEST_MESSAGE } from "./http";
import { CLOUD_PATHS, type CloudLaneArchiveAsks } from "./contract";
import { NO_LANE_CODE, deleteThroughGate } from "./deleteGate";
import { cleanupBusy } from "./jobs";
import { laneArchiveStatement } from "./lanesWithoutComputer";
import { runAfterSteps } from "./computerDeleteAfter";
import { RELEASED, SAVED_RUNNER_OWNERS_SQL } from "./runnerComputers";
import { callingComputer } from "./sessionCopies";
import { CloudProviderError, type CloudProvider } from "./provider";
import { logCloud, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

const LANE_ID = /^[A-Za-z0-9._:-]{1,160}$/;
/** Computers one minute's tick tries to free. */
const FREE_PER_TICK = 5;
/** Between two tries for the same save. */
const RETRY_MS = 15 * 60_000;

/** The `lane_id` of a row for a computer an archived chat borrowed; its `report_id` is that chat. */
const BORROWED = "";

/**
 * A computer that may go for an archive: a lane's, only while it still rests
 * from the very save that said "archived", with no other lane in use on it; a
 * borrowed one, while the chat still has it and nothing was saved from it. Both
 * only when that save says itself that it holds everything: the chats, and the
 * files git ignores (a computer with an older DAEX never says so). A scout's own
 * is never freed here.
 */
const FREEABLE = `
  select c.* from cloud_lane_archives a join cloud_computers c on c.instance_id = a.instance_id
    join cloud_computer_saves s on s.instance_id = c.instance_id and s.report_id = c.backup_report_id and s.all_saved = 1 and s.ignored_saved = 1
  where c.deleted_at is null and c.mac_delete_after_save_at is null
    and c.backup_report_state = 'current' and c.backup_rest_at is not null and c.status in ('sleeping', 'stopped')
    and case when a.lane_id = '${BORROWED}' then
        exists (select 1 from cloud_chat_runners r where r.instance_id = c.instance_id and r.chat_id = a.report_id)
        and not exists (select 1 from cloud_lane_backups b where b.user_id = c.user_id and b.machine_key = c.machine_key and b.upload_id is not null)
      else c.lane_id = a.lane_id and c.backup_report_id = a.report_id and a.asked <> 2
        and s.lanes_in_use is not null and not exists (select 1 from json_each(s.lanes_in_use) u where u.value <> a.lane_id) and not exists (select 1 from cloud_chat_runners r where r.instance_id = c.instance_id) end
    and not exists (select 1 from cloud_bot_computers b where b.instance_id = c.instance_id and b.unlinked_at is null)
    and not exists (select 1 from cloud_wakes w where w.instance_id = c.instance_id)
    and not exists (select 1 from cloud_chat_messages m where m.instance_id = c.instance_id and m.state in ('queued', 'sending', 'waiting_for_sign_in'))`;

/** Frees one archived computer now, or says why it stays (a code for the log). Never wakes it. */
async function freeArchivedComputer(env: CloudEnv, provider: CloudProvider, instanceId: string): Promise<"freed" | "not_resting" | "busy" | "blocked" | "failed"> {
  const freeable = () => env.DB.prepare(`${FREEABLE} and c.instance_id = ?`).bind(instanceId).first<ComputerRow>();
  const computer = await freeable();
  if (!computer) return "not_resting";
  if (await isCloudBlocked(env, computer.user_id)) return "blocked";
  if (await cleanupBusy(env, instanceId)) return "busy";
  try {
    const borrowed = await env.DB.prepare("select 1 from cloud_chat_runners where instance_id = ?").bind(instanceId).first() != null;
    // `stands`: what else an archive asks (no other lane in use there, no message or wake that waits), read again under the claim.
    // Without a name the lane could not be listed, and would be lost: it needs one.
    const gone = await deleteThroughGate(env, provider, computer, { who: "archive", reason: borrowed ? "chat_archived" : "lane_archived" },
      { ask: { at: Date.now(), waits: true, save: "rest", stands: async () => await freeable() != null }, keepLane: borrowed ? null : { reason: "freed", required: true } });
    if (!gone.ok) return gone.code === "computer_busy" || gone.code === "computer_deleting" ? "busy" : gone.code === NO_LANE_CODE ? "failed" : "not_resting";
    logCloud("cloud.lane_archive_freed", { userId: computer.user_id, instanceId });
    return "freed";
  } catch (error) {
    // A Mac whose drive still saves refuses for now: the next try gets it.
    reportCloudFailure("cloud.lane_archive_free_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return "failed";
  }
}

/**
 * The computers whose chat was deleted (`releaseBorrowedComputersForChats`): saved now when awake, then deleted, while
 * that chat still has them. Asleep, one goes only with the save it rests with, and never wakes for it.
 */
async function deleteReleased(env: CloudEnv, provider: CloudProvider, now: number): Promise<number> {
  const released = "select c.*, a.report_id as released_by from cloud_lane_archives a join cloud_computers c on c.instance_id = a.instance_id join cloud_chat_runners r on r.instance_id = c.instance_id and r.chat_id = a.report_id where a.asked = ? and c.deleted_at is null and c.mac_delete_after_save_at is null";
  const due = (await env.DB.prepare(`${released} and a.next_at <= ? order by a.next_at limit ?`).bind(RELEASED, now, FREE_PER_TICK).all<ComputerRow>()).results ?? [];
  const ended = await Promise.all(due.map(async (computer): Promise<number> => {
    const instanceId = computer.instance_id;
    // Written first, so overlapping ticks try it once.
    const taken = await env.DB.prepare("update cloud_lane_archives set next_at = ? where instance_id = ? and next_at <= ?").bind(now + RETRY_MS, instanceId, now).run();
    if ((taken.meta?.changes ?? 0) !== 1) return 0;
    try {
      const gone = await deleteThroughGate(env, provider, computer, { who: "system", reason: "chat_deleted" }, {
        // What its own brain saved (shells, Git summaries, `@` menus) goes with it, and its work is kept for the undo.
        ask: { at: Date.now(), waits: true, save: "make", chatsGo: true, stands: async () => await env.DB.prepare(`${released} and c.instance_id = ?`).bind(RELEASED, instanceId).first() != null },
        after: releasedAfter(computer), owe: true,
      });
      if (!gone.ok) {
        logCloud("cloud.released_computer_waits", { instanceId, code: gone.code });
        return 0;
      }
      if (gone.state === "deleted") await runAfterSteps(env, provider, computer, releasedAfter(computer), now, "chat_deleted");
      return 1;
    } catch (error) {
      reportCloudFailure("cloud.released_computer_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
      return 0;
    }
  }));
  return ended.reduce((sum, one) => sum + one, 0);
}

const releasedAfter = (computer: ComputerRow) => ({ personDeletedLane: false, laneId: computer.lane_id ?? null, machineKey: computer.machine_key ?? null });

/** From the minute cron: the archived lanes whose computers rest with everything saved, and the computers of deleted chats. Indexed reads when there are none. */
export async function runLaneArchives(env: CloudEnv, provider: CloudProvider, now: number): Promise<number> {
  // A row outlives its computer when something else deleted it.
  await env.DB.prepare("delete from cloud_lane_archives where next_at <= ? and not exists (select 1 from cloud_computers c where c.instance_id = cloud_lane_archives.instance_id and c.deleted_at is null)").bind(now).run();
  const released = await deleteReleased(env, provider, now);
  const due = (await env.DB.prepare(`${FREEABLE} and a.asked <> ${RELEASED} and a.next_at <= ? order by a.next_at limit ?`).bind(now, FREE_PER_TICK).all<ComputerRow>()).results ?? [];
  let freed = released;
  for (const { instance_id: instanceId } of due) {
    // Written first, so overlapping ticks try it once.
    const taken = await env.DB.prepare("update cloud_lane_archives set next_at = ? where instance_id = ? and next_at <= ?").bind(now + RETRY_MS, instanceId, now).run();
    if ((taken.meta?.changes ?? 0) !== 1) continue;
    const outcome = await freeArchivedComputer(env, provider, instanceId);
    if (outcome === "freed") freed += 1;
    else logCloud("cloud.lane_archive_waits", { instanceId, why: outcome });
  }
  return freed;
}

/** The computers these chats borrowed may go, or may not any more (`archived` false). Rows only. */
async function archiveRunners(env: CloudEnv, userId: string, chatIds: readonly string[], archived: boolean, now: number): Promise<void> {
  if (!chatIds.length) return;
  const ids = JSON.stringify(chatIds);
  if (!archived) {
    await env.DB.prepare(`delete from cloud_lane_archives where user_id = ? and lane_id = '${BORROWED}' and report_id in (select value from json_each(?))`).bind(userId, ids).run();
    return;
  }
  await env.DB.prepare(`
    insert into cloud_lane_archives (instance_id, user_id, lane_id, report_id, archived_at, next_at)
    select r.instance_id, r.user_id, '${BORROWED}', r.chat_id, ?, ? from cloud_chat_runners r
    where r.user_id = ? and r.chat_id in (select value from json_each(?))
      and exists (select 1 from cloud_computers c where c.instance_id = r.instance_id and c.deleted_at is null)
    on conflict (instance_id) do update set lane_id = excluded.lane_id, report_id = excluded.report_id, archived_at = excluded.archived_at, next_at = excluded.next_at
  `).bind(now, now, userId, ids).run();
}

/** Chats of one archive. A lane rarely has more than a few dozen. */
const MAX_CHATS = 1_000;

/** `POST /cloud/runner-chat/archived { chatIds, archived }`: a brain archived or unarchived these chats. */
export async function routeRunnerChatsArchived(request: Request, env: CloudEnv, userId: string, now: number): Promise<Response> {
  if (request.method !== "POST") return notFound();
  const body = await readJson(request);
  const chatIds = Array.isArray(body?.chatIds) ? body.chatIds : null;
  if (typeof body?.archived !== "boolean" || !chatIds || chatIds.length > MAX_CHATS || !chatIds.every((id): id is string => typeof id === "string" && LANE_ID.test(id))) {
    return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  }
  await archiveRunners(env, userId, chatIds, body.archived, now);
  return json({ ok: true });
}

const notFound = () => fail("not_found", "DAEX Cloud has no such lane.", 404);

/**
 * `GET /cloud/lanes/archived`, from a computer: what the person did to its lane while it slept (`CloudLaneArchiveAsks`).
 * `POST` with one of them: it is done there. A message that waits for the computer means the lane is in use, so an
 * archive from before it ends here, and the brain never hears of it.
 */
export async function routeLaneArchiveAsks(request: Request, env: CloudEnv, userId: string): Promise<Response> {
  const body = request.method === "POST" ? await readJson(request) : null;
  const computer = await callingComputer(env, request, userId, body?.instanceId);
  if (!computer || computer.deleted_at != null) return notFound();
  if (request.method === "POST") {
    if (typeof body?.laneId !== "string" || typeof body.archived !== "boolean") return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
    await (body.archived
      ? env.DB.prepare("update cloud_lane_archives set asked = 0, report_id = '' where instance_id = ? and lane_id = ? and asked = 1")
      : env.DB.prepare("delete from cloud_lane_archives where instance_id = ? and lane_id = ? and asked = 2")).bind(computer.instance_id, body.laneId).run();
    return json({ ok: true });
  }
  if (request.method !== "GET") return notFound();
  await env.DB.prepare(`
    delete from cloud_lane_archives where instance_id = ?1 and asked = 1 and lane_id <> '${BORROWED}'
      and exists (select 1 from cloud_chat_messages m where m.instance_id = ?1 and m.state in ('queued', 'sending', 'waiting_for_sign_in'))
  `).bind(computer.instance_id).run();
  const rows = (await env.DB.prepare(`select lane_id, asked from cloud_lane_archives where instance_id = ? and asked <> 0 and lane_id <> '${BORROWED}'`)
    .bind(computer.instance_id).all<{ lane_id: string; asked: number }>()).results ?? [];
  return json({ asks: rows.map((row) => ({ laneId: row.lane_id, archived: row.asked === 1 })) } satisfies CloudLaneArchiveAsks);
}

/**
 * `POST /cloud/lanes/archived/:lane { archived }`: archives or unarchives a
 * lane with nothing awake. The lane is archived at once. Its computer goes now
 * when it rests with everything saved; else it stays asleep with the work, and
 * the minute cron tries again while that save is good. A lane whose computer is
 * awake is archived there (`lanes.archive`): 409 `computer_awake`.
 */
export async function routeLaneArchive(request: Request, path: string, env: CloudEnv, provider: CloudProvider | null, userId: string, now: number): Promise<Response> {
  let laneId = "";
  try {
    laneId = decodeURIComponent(path.slice(CLOUD_PATHS.laneArchive.length + 1));
  } catch {
    // Not an id: refused below.
  }
  if (!LANE_ID.test(laneId) || request.method !== "POST") return notFound();
  const body = await readJson(request);
  if (typeof body?.archived !== "boolean") return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const computer = await env.DB.prepare("select * from cloud_computers where user_id = ? and lane_id = ? and deleted_at is null and mac_delete_after_save_at is null order by created_at desc limit 1")
    .bind(userId, laneId).first<ComputerRow>();
  // No brain hears of this archive, so what the lane's chats borrowed is found from their saved copies.
  const chats = (await env.DB.prepare(`select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ? and lane_id = ? limit ?`).bind(userId, laneId, MAX_CHATS).all<{ chat_id: string }>()).results ?? [];
  const alsoBorrowed = () => archiveRunners(env, userId, chats.map((chat) => chat.chat_id), body.archived === true, now);
  if (!computer) {
    const changed = await env.DB.prepare("update cloud_lanes_without_computer set archived_at = case when ? then coalesce(archived_at, ?) else null end where user_id = ? and lane_id = ?")
      .bind(body.archived ? 1 : 0, now, userId, laneId).run();
    if ((changed.meta?.changes ?? 0) !== 1) return notFound();
    await alsoBorrowed();
    return json({ ok: true });
  }
  if (computer.status !== "sleeping" && computer.status !== "stopped") return fail("computer_awake", "This lane is in use. Archive or unarchive it there.", 409);
  if (!body.archived) {
    // Its own brain may have archived the lane, and it sleeps on: it hears of this at its next wake, which the next message makes.
    await env.DB.prepare(`
      insert into cloud_lane_archives (instance_id, user_id, lane_id, report_id, archived_at, asked, next_at) values (?, ?, ?, '', ?, 2, ?)
      on conflict (instance_id) do update set lane_id = excluded.lane_id, report_id = '', asked = 2, next_at = excluded.next_at
    `).bind(computer.instance_id, userId, laneId, now, now + RETRY_MS).run();
    await alsoBorrowed();
    return json({ ok: true });
  }
  // For the save it rests with: anyone who uses the computer after this makes another, and then it never goes for this archive.
  await laneArchiveStatement(env, computer, { reportId: computer.backup_report_id ?? "", archivedAt: now, asked: true, nextAt: now + RETRY_MS }).run();
  await alsoBorrowed();
  if (provider) await freeArchivedComputer(env, provider, computer.instance_id);
  return json({ ok: true });
}

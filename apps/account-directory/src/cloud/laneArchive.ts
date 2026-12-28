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
 * - A shared runner borrowed by a lane (`cloud_chat_runners.lane_id`) belongs
 *   to that lane, never to the chat that started it: chat archive and delete
 *   cleanup skip it, and only the lane's own lifecycle routes archive,
 *   restore or delete it (`archiveLaneRunners`, `cancelLaneRunnerCleanup`).
 * - Nothing goes while anything is in doubt: a save that failed or didn't fit,
 *   or that left out a chat or the files git ignores, another lane in use there,
 *   a start since the save, a message or a timed wake-up that waits for this
 *   computer, a move or an update. The computer then stays asleep, and the next
 *   save tries again.
 */

import { isCloudBlocked } from "./blocks";
import { releaseLaneRunnerComputers } from "./deleteAsks";
import { fail, json, readJson, UNREADABLE_REQUEST_MESSAGE } from "./http";
import { CLOUD_PATHS, type CloudLaneArchiveAsks, type CloudLaneArchived } from "./contract";
import { captureCloudWork, workRefusal } from "./analytics";
import { NO_LANE_CODE, deleteThroughGate } from "./deleteGate";
import { lastSave } from "./deleteSave";
import { cleanupBusy } from "./jobs";
import { laneRunnerArchiveStatement } from "./laneRunnerStatements";
import { laneArchiveStatement } from "./lanesWithoutComputer";
import { SAVED_RUNNER_OWNERS_SQL } from "./runnerComputers";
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
    and a.user_id = c.user_id
    and c.backup_report_state = 'current' and c.backup_rest_at is not null and c.status in ('sleeping', 'stopped')
    and a.asked <> 2
    and (
      (a.lane_id = '${BORROWED}' and coalesce(a.runner_lane_id, '') = ''
        and exists (select 1 from cloud_chat_runners r where r.instance_id = c.instance_id and r.user_id = c.user_id and r.chat_id = a.report_id and coalesce(r.lane_id, '') = '')
        and not exists (select 1 from cloud_lane_backups b where b.user_id = c.user_id and b.machine_key = c.machine_key and b.upload_id is not null))
      or (a.lane_id = '${BORROWED}' and coalesce(a.runner_lane_id, '') <> '' and a.report_id = ''
        and c.lane_id is null
        and exists (select 1 from cloud_chat_runners r where r.instance_id = c.instance_id and r.user_id = c.user_id and coalesce(r.lane_id, '') = a.runner_lane_id)
        and not exists (select 1 from cloud_lane_backups b where b.user_id = c.user_id and b.machine_key = c.machine_key and b.upload_id is not null))
      or (a.lane_id <> '' and coalesce(a.runner_lane_id, '') = ''
        and c.lane_id = a.lane_id and c.backup_report_id = a.report_id
        and s.lanes_in_use is not null and not exists (select 1 from json_each(s.lanes_in_use) u where u.value <> a.lane_id)
        and not exists (select 1 from cloud_chat_runners r where r.instance_id = c.instance_id))
    )
    and not exists (select 1 from cloud_bot_computers b where b.instance_id = c.instance_id and b.unlinked_at is null)
    and not exists (select 1 from cloud_wakes w where w.instance_id = c.instance_id)
    and not exists (select 1 from cloud_chat_messages m where m.instance_id = c.instance_id and m.state in ('queued', 'sending', 'waiting_for_sign_in'))`;

const IN_USE_SENTENCE = "Something else still needs its computer, so it stays asleep for now.";

/** Frees one archived computer now, or says why it stays (a code for the log, and a sentence for the person). Never wakes it. */
async function freeArchivedComputer(env: CloudEnv, provider: CloudProvider, instanceId: string, requested?: ComputerRow): Promise<{ why: "freed" | "not_resting" | "busy" | "blocked" | "failed"; stays: string | null }> {
  const stays = (why: "not_resting" | "busy" | "blocked" | "failed", sentence = IN_USE_SENTENCE) => ({ why, stays: sentence });
  const freeable = () => env.DB.prepare(`${FREEABLE} and c.instance_id = ?`).bind(instanceId).first<ComputerRow>();
  const computer = await freeable();
  if (!computer) {
    const saved = await lastSave(env, instanceId, { chats: true, restingOnly: true });
    // Count the person's attempt once, never each sweep of the same archive.
    if (requested && !saved.ok) captureCloudWork(env, requested, "free", "held", workRefusal(saved.code), Date.now());
    return stays("not_resting", saved.ok ? undefined : saved.reason);
  }
  if (await isCloudBlocked(env, computer.user_id)) return stays("blocked");
  if (await cleanupBusy(env, instanceId)) return stays("busy");
  try {
    const link = await env.DB.prepare("select coalesce(lane_id, '') as lane_id from cloud_chat_runners where instance_id = ? and user_id = ?")
      .bind(instanceId, computer.user_id).first<{ lane_id: string }>();
    const borrowed = link != null;
    // A shared lane runner has no lane of its own on this server (`cloud_computers.lane_id` is never borrowed): no lane to keep.
    const shared = borrowed && link!.lane_id !== "";
    // `stands`: what else an archive asks (no other lane in use there, no message or wake that waits), read again under the claim.
    // Without a name the lane could not be listed, and would be lost: it needs one.
    const gone = await deleteThroughGate(env, provider, computer, { who: "archive", reason: shared || !borrowed ? "lane_archived" : "chat_archived" },
      { ask: { at: Date.now(), waits: true, save: "rest", stands: async () => await freeable() != null }, keepLane: borrowed ? null : { reason: "freed", required: true } });
    if (!gone.ok) return stays(gone.code === "computer_busy" || gone.code === "computer_deleting" ? "busy" : gone.code === NO_LANE_CODE ? "failed" : "not_resting", gone.unsaved ? gone.reason : undefined);
    logCloud("cloud.lane_archive_freed", { userId: computer.user_id, instanceId });
    return { why: "freed", stays: null };
  } catch (error) {
    // A Mac whose drive still saves refuses for now: the next try gets it.
    reportCloudFailure("cloud.lane_archive_free_failed", { instanceId, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return stays("failed");
  }
}

/** From the minute cron: the archived lanes whose computers rest with everything saved. Indexed reads when there are none. */
export async function runLaneArchives(env: CloudEnv, provider: CloudProvider, now: number): Promise<number> {
  // A row outlives its computer when something else deleted it.
  await env.DB.prepare("delete from cloud_lane_archives where next_at <= ? and not exists (select 1 from cloud_computers c where c.instance_id = cloud_lane_archives.instance_id and c.deleted_at is null)").bind(now).run();
  const due = (await env.DB.prepare(`${FREEABLE} and a.next_at <= ? order by a.next_at limit ?`).bind(now, FREE_PER_TICK).all<ComputerRow>()).results ?? [];
  let freed = 0;
  for (const { instance_id: instanceId } of due) {
    // Written first, so overlapping ticks try it once.
    const taken = await env.DB.prepare("update cloud_lane_archives set next_at = ? where instance_id = ? and next_at <= ?").bind(now + RETRY_MS, instanceId, now).run();
    if ((taken.meta?.changes ?? 0) !== 1) continue;
    const { why } = await freeArchivedComputer(env, provider, instanceId);
    if (why === "freed") freed += 1;
    else logCloud("cloud.lane_archive_waits", { instanceId, why });
  }
  return freed;
}

/** The computers these chats borrowed may go, or may not any more (`archived` false). Rows only. Legacy chat-owned runners only: a shared lane runner is never a chat's. */
async function archiveRunners(env: CloudEnv, userId: string, chatIds: readonly string[], archived: boolean, now: number): Promise<void> {
  if (!chatIds.length) return;
  const ids = JSON.stringify(chatIds);
  if (!archived) {
    await env.DB.prepare(`delete from cloud_lane_archives where user_id = ? and lane_id = '${BORROWED}' and coalesce(runner_lane_id, '') = '' and report_id in (select value from json_each(?))`).bind(userId, ids).run();
    return;
  }
  await env.DB.prepare(`
    insert into cloud_lane_archives (instance_id, user_id, lane_id, report_id, archived_at, next_at)
    select r.instance_id, r.user_id, '${BORROWED}', r.chat_id, ?, ? from cloud_chat_runners r
    where r.user_id = ? and r.chat_id in (select value from json_each(?))
      and coalesce(r.lane_id, '') = ''
      and exists (select 1 from cloud_computers c where c.instance_id = r.instance_id and c.deleted_at is null)
    on conflict (instance_id) do update set lane_id = excluded.lane_id, report_id = excluded.report_id, archived_at = excluded.archived_at, next_at = excluded.next_at
    where cloud_lane_archives.lane_id = '' and coalesce(cloud_lane_archives.runner_lane_id, '') = ''
  `).bind(now, now, userId, ids).run();
}

/**
 * Scope-aware lane archive for a lane's shared runners, for the local lane
 * lifecycle routes to call after pending writes settle and awake runners are
 * put to sleep. `archived` true records pending cleanup for live runners owned
 * by this user's lane (`cloud_chat_runners.lane_id`); the minute sweep frees
 * one only once it rests from a complete save with no saved work or pending
 * messages. `archived` false cancels that cleanup. Legacy chat-owned runners
 * and other lanes are never touched, and `cloud_computers.lane_id` is never
 * set or read for a borrowed runner. Returns the number of rows written.
 */
export async function archiveLaneRunners(env: CloudEnv, userId: string, laneId: string, archived: boolean, now: number): Promise<number> {
  if (!LANE_ID.test(laneId)) return 0;
  const stored = await laneRunnerArchiveStatement(env, userId, laneId, archived, now).run();
  return stored.meta?.changes ?? 0;
}

/**
 * Restore/unarchive of a lane cancels its pending cleanup: archive rows for its shared runners and
 * queued lane-runner deletes. Scoped to the authenticated owner and lane; a pending delete rechecks
 * ownership and the ask row under the delete gate's claim, so a restore before that claim refuses it.
 */
export async function cancelLaneRunnerCleanup(env: CloudEnv, userId: string, laneId: string): Promise<{ archives: number; asks: number }> {
  if (!LANE_ID.test(laneId)) return { archives: 0, asks: 0 };
  const [archives, asks] = await env.DB.batch([
    env.DB.prepare(`delete from cloud_lane_archives where user_id = ? and lane_id = '${BORROWED}' and runner_lane_id = ?`).bind(userId, laneId),
    env.DB.prepare("delete from cloud_delete_asks where user_id = ? and lane_id = ?").bind(userId, laneId),
  ]);
  return { archives: archives?.meta?.changes ?? 0, asks: asks?.meta?.changes ?? 0 };
}

/** Chats of one archive. A lane rarely has more than a few dozen. */
const MAX_CHATS = 1_000;

/** A local lane has no lane computer. Its brain reports lifecycle changes after
 * committing them, even if the lane had no remaining chats at that point. */
export async function routeRunnerLane(request: Request, env: CloudEnv, userId: string, now: number): Promise<Response> {
  if (request.method !== "POST") return notFound();
  const body = await readJson(request);
  if (typeof body?.laneId !== "string" || !LANE_ID.test(body.laneId)) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  switch (body.state) {
    case "archived":
      await archiveLaneRunners(env, userId, body.laneId, true, now);
      break;
    case "deleted":
      await releaseLaneRunnerComputers(env, userId, body.laneId, now);
      break;
    case "restored":
      await cancelLaneRunnerCleanup(env, userId, body.laneId);
      break;
    default:
      return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  }
  return json({ ok: true });
}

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
 * the minute cron tries again while that save is good, and the answer says why (`computerStays`). A lane whose computer is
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
    await archiveLaneRunners(env, userId, laneId, body.archived, now);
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
    await archiveLaneRunners(env, userId, laneId, false, now);
    return json({ ok: true });
  }
  // For the save it rests with: anyone who uses the computer after this makes another, and then it never goes for this archive.
  await laneArchiveStatement(env, computer, { reportId: computer.backup_report_id ?? "", archivedAt: now, asked: true, nextAt: now + RETRY_MS }).run();
  await alsoBorrowed();
  await archiveLaneRunners(env, userId, laneId, true, now);
  const stays = provider ? (await freeArchivedComputer(env, provider, computer.instance_id, computer)).stays : IN_USE_SENTENCE;
  return json({ ok: true, ...(stays ? { computerStays: stays } : {}) } satisfies CloudLaneArchived);
}

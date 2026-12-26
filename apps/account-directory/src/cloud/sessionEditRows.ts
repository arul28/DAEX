import type { SessionWorkGroup } from "../../../desktop/src/shared/workGroups";
import { cloudWorkGroupOf, type CloudComputerFeature } from "./contract";
import { RELEASED } from "./runnerComputers";
import { openJson, sealJson, type UserKeys } from "./seal";
import { handOverEditsSql, handedToSql, logCloud, namesFeature, type CloudEnv, type ComputerRow } from "./store";

/**
 * The rows of `cloud_session_edits` as the saved copies read them: a session a
 * client deleted while its computer was not awake is in no saved list, though
 * the computer still holds it until it wakes, and what a client set on one
 * stays on its saved row. The edits themselves are in `sessionEdits.ts`.
 */

export type EditRow = {
  user_id: string;
  machine_key: string;
  session_id: string;
  /** The new title, or with a Workstream Group change both (`EditText`). */
  title_sealed: string | null;
  pinned: number | null;
  snoozed_until: number | null;
  settled_at: number | null;
  deleted_at: number | null;
  deleted_with: string | null;
  /** 1: a subagent that can be in another project than the chat it was deleted with (`maybeInOtherProjects`). */
  other_project: number | null;
  taken_at: number | null;
  /** The computers that took this one's place and got the delete too, an id a line (`movePendingEditsStatements`, `handedToSql`). */
  handed_to: string | null;
  /** The chat this subagent was deleted with, when it moved to this computer without it: its undo takes this one back too. */
  undo_with: string | null;
  updated_at: number;
};

/** What a client set on a session, as its saved row's sealed summary carries it. */
export type SummaryPatch = { title?: string; pinned?: boolean; snoozedUntil?: string | null; settledAt?: string | null; workGroup?: SessionWorkGroup | null };

const SESSION_EDITS_FEATURE: CloudComputerFeature = "session_edits";

/** The words of an edit, sealed in one column. */
export type EditText = Pick<SummaryPatch, "title" | "workGroup">;

const editTextAad = (userId: string, sessionId: string): string => `ade.cloud.session.edit.v1\0${userId}\0${sessionId}`;

/** A title alone is stored as plain text, as every server version reads it. */
export async function sealEditText(keys: UserKeys, userId: string, sessionId: string, text: EditText): Promise<string> {
  return await sealJson(keys, editTextAad(userId, sessionId), text.workGroup === undefined ? text.title : text);
}

/** Two computers' edits put together (`handOverEditsSql`) are a line each, the newer first, until the next edit seals them as one. */
export async function openEditText(keys: UserKeys, row: Pick<EditRow, "user_id" | "session_id" | "title_sealed">): Promise<EditText> {
  const text: EditText = {};
  for (const sealed of (row.title_sealed ?? "").split("\n").reverse()) {
    const opened = await openJson(keys, editTextAad(row.user_id, row.session_id), sealed);
    if (typeof opened === "string") text.title = opened;
    if (!opened || typeof opened !== "object") continue;
    const { title, workGroup: group } = opened as Record<string, unknown>;
    const workGroup = cloudWorkGroupOf(group);
    if (typeof title === "string") text.title = title;
    if (workGroup !== undefined) text.workGroup = workGroup;
  }
  return text;
}

const isoOrNull = (ms: number): string | null => (ms > 0 ? new Date(ms).toISOString() : null);

/** What an edit sets; a key left out is no change. */
export async function editValues(keys: UserKeys, row: EditRow): Promise<SummaryPatch> {
  return {
    ...await openEditText(keys, row),
    ...(row.pinned != null ? { pinned: row.pinned === 1 } : {}),
    ...(row.snoozed_until != null ? { snoozedUntil: isoOrNull(row.snoozed_until) } : {}),
    ...(row.settled_at != null ? { settledAt: isoOrNull(row.settled_at) } : {}),
  };
}

/** Whether a computer has edits yet to do. */
export async function hasPendingEdits(env: Pick<CloudEnv, "DB">, userId: string, machineKey: string): Promise<boolean> {
  return await env.DB.prepare("select 1 from cloud_session_edits where user_id = ? and machine_key = ? limit 1").bind(userId, machineKey).first() != null;
}

async function pendingEdit(env: Pick<CloudEnv, "DB">, userId: string, machineKey: string, sessionId: string): Promise<EditRow | null> {
  return await env.DB.prepare("select * from cloud_session_edits where user_id = ? and machine_key = ? and session_id = ?")
    .bind(userId, machineKey, sessionId).first<EditRow>();
}

/** What clients set on this session that its computer has yet to do: the newest word of all of them. */
export async function pendingValues(env: Pick<CloudEnv, "DB">, keys: UserKeys, userId: string, machineKey: string, sessionId: string): Promise<SummaryPatch> {
  const row = await pendingEdit(env, userId, machineKey, sessionId);
  return row ? await editValues(keys, row) : {};
}

/**
 * The same, for the row a computer saves now, whose own values would take
 * them back. A computer on an older DAEX never does an edit: a delete waiting
 * for it ends once the session is used there again, or it would take that
 * later work the day the computer updates. The same for a Workstream Group
 * change and a computer that says nothing of groups in its row, so can't make
 * one (`groupEnded`): the copy then says nothing of a group either, as its computer.
 */
export async function pendingValuesAtSave(
  env: Pick<CloudEnv, "DB">,
  keys: UserKeys,
  computer: Pick<ComputerRow, "ade_version_at" | "ade_features">,
  saved: { userId: string; machineKey: string; sessionId: string; lastActivityMs: number | null; saysGroup: boolean },
  now: number,
): Promise<{ values: SummaryPatch; editedAt: number | null; groupEnded: boolean }> {
  const { userId, machineKey, sessionId } = saved;
  const row = await pendingEdit(env, userId, machineKey, sessionId);
  if (!row) return { values: {}, editedAt: null, groupEnded: false };
  const olderDaex = computer.ade_version_at != null && !namesFeature(computer.ade_features, SESSION_EDITS_FEATURE);
  if (olderDaex && row.deleted_at != null && (saved.lastActivityMs ?? 0) > row.deleted_at) {
    await takeBackDelete(env, userId, row.deleted_with ?? sessionId, now);
    logCloud("cloud.session_delete_outlived", { userId, machineKey, sessionId });
  }
  const values = await editValues(keys, row);
  const groupEnded = !saved.saysGroup && values.workGroup !== undefined && (saved.lastActivityMs ?? 0) > row.updated_at;
  if (groupEnded) {
    delete values.workGroup;
    const edit = [userId, machineKey, sessionId, row.updated_at];
    const [ended] = await env.DB.batch([
      env.DB.prepare("update cloud_session_edits set title_sealed = ? where user_id = ? and machine_key = ? and session_id = ? and updated_at = ? and title_sealed is ?")
        .bind(values.title === undefined ? null : await sealEditText(keys, userId, sessionId, { title: values.title }), ...edit, row.title_sealed),
      env.DB.prepare("delete from cloud_session_edits where user_id = ? and machine_key = ? and session_id = ? and updated_at = ? and title_sealed is null and pinned is null and snoozed_until is null and settled_at is null and deleted_at is null")
        .bind(...edit),
    ]);
    // Changed since it was read, by an answer or another edit: what waits now decides.
    if (!ended?.meta?.changes) return pendingValuesAtSave(env, keys, computer, saved, now);
    logCloud("cloud.session_group_outlived", { userId, machineKey, sessionId });
  }
  return { values, editedAt: row.updated_at, groupEnded };
}

/**
 * What the pending edit sets when it came after a save read it (`editedAt`),
 * else null. An edit writes itself before the saved row, so a save that asks
 * this after its own write never leaves the older values standing.
 */
export async function editedSinceSave(env: Pick<CloudEnv, "DB">, keys: UserKeys, userId: string, machineKey: string, sessionId: string, editedAt: number | null): Promise<SummaryPatch | null> {
  const row = await pendingEdit(env, userId, machineKey, sessionId);
  return row && row.updated_at !== editedAt ? await editValues(keys, row) : null;
}

/**
 * Puts what the pending edits say now into the settled column of these saved
 * chats. One statement reads and writes, so of two devices at once the last
 * word stands. An edit its computer has done is in the row that computer saves.
 * `savedUnder`: the keys their copies are under, when a computer they moved from left them.
 */
export async function showPendingSettles(env: Pick<CloudEnv, "DB">, userId: string, machineKey: string, chatIds: string[], savedUnder: string[] = [machineKey]): Promise<void> {
  await env.DB.prepare(`
    update cloud_chat_copies set settled_at = nullif(e.settled_at, 0) from cloud_session_edits e
    where cloud_chat_copies.user_id = ? and cloud_chat_copies.machine_key in (select value from json_each(?)) and cloud_chat_copies.chat_id in (select value from json_each(?))
      and e.user_id = cloud_chat_copies.user_id and e.machine_key = ? and e.session_id = cloud_chat_copies.chat_id and e.settled_at is not null
  `).bind(userId, JSON.stringify(savedUnder), JSON.stringify(chatIds), machineKey).run();
}

/**
 * A saved session got a new computer (a move of its copy): what clients did to
 * it, and to subagents deleted with it, is that computer's to do now. Left
 * under the old key it would hide the session everywhere while the new
 * computer kept running it. No `sessionId`: all that waits under the old key.
 * `besideInstanceId`: the new computer, when the old one goes on with the same sessions on its disk. A delete is then
 * for both to do, or the old one would save the chat again, and goes to the new one once. A subagent that moves alone takes its delete along as its own: the chat it was
 * deleted with has none there, and still takes it back with its own (`undo_with`).
 */
export function movePendingEditsStatements(
  env: Pick<CloudEnv, "DB">,
  args: { userId: string; fromMachineKey: string; toMachineKey: string; sessionId?: string; besideInstanceId?: string; onlyIf?: { sql: string; binds: Array<string | number> } },
): D1PreparedStatement[] {
  const { sessionId, besideInstanceId, onlyIf } = args;
  const which = `e.user_id = ? and e.machine_key = ?${sessionId ? " and (e.session_id = ? or e.deleted_with = ?)" : ""}${onlyIf ? ` and ${onlyIf.sql}` : ""}`;
  const binds = [args.userId, args.fromMachineKey, ...(sessionId ? [sessionId, sessionId] : []), ...(onlyIf?.binds ?? [])];
  return [
    ...(sessionId ? [env.DB.prepare(`update cloud_session_edits as e set undo_with = coalesce(deleted_with, undo_with), deleted_with = null, other_project = null where ${which} and e.session_id = ?`).bind(...binds, sessionId)] : []),
    env.DB.prepare(handOverEditsSql("?", `cloud_session_edits e where ${which}${besideInstanceId ? ` and not ${handedToSql("?")}` : ""}`)).bind(args.toMachineKey, ...binds, ...(besideInstanceId ? [besideInstanceId] : [])),
    env.DB.prepare(`delete from cloud_session_edits as e where ${which}${besideInstanceId ? " and e.deleted_at is null" : ""}`).bind(...binds),
    // Its rows are only deletes from here: a value left on one would go over later, over newer ones.
    ...(besideInstanceId ? [env.DB.prepare(`update cloud_session_edits as e set title_sealed = null, pinned = null, snoozed_until = null, settled_at = null, handed_to = case when ${handedToSql("?")} then e.handed_to else coalesce(e.handed_to || char(10), '') || ? end where ${which}`).bind(besideInstanceId, besideInstanceId, ...binds)] : []),
  ];
}

/**
 * Takes back a delete no computer has read yet, the chat's subagents with it. False when there is none, or it is too
 * late. Whichever computer it waits for: any one hides the chat (`notDeletedSql`), and a size change can have moved it.
 */
export async function takeBackDelete(env: Pick<CloudEnv, "DB">, userId: string, root: string, now: number): Promise<boolean> {
  // The chat's own delete waits, and no computer has read it.
  const inTime = `exists (select 1 from cloud_session_edits r where r.user_id = ?1 and r.session_id = ?2 and r.deleted_at is not null)
        and not exists (select 1 from cloud_session_edits r where r.user_id = ?1 and r.session_id = ?2 and r.deleted_at is not null and r.taken_at is not null)`;
  const takeBack = "update cloud_session_edits set deleted_at = null, deleted_with = null, handed_to = null, undo_with = null, updated_at = max(updated_at + 1, ?3)";
  // The subagents first: they read the chat's row as it waits. Another change of the chat that waits says nothing of its delete.
  const [, , result] = await env.DB.batch([
    // What they borrowed stays with them, when its delete is still to come (`releaseBorrowedComputersForChats`).
    env.DB.prepare(`delete from cloud_lane_archives where user_id = ?1 and asked = ${RELEASED} and ${inTime}
      and (report_id = ?2 or report_id in (select session_id from cloud_session_edits where user_id = ?1 and deleted_with = ?2))`).bind(userId, root),
    env.DB.prepare(`${takeBack} where user_id = ?1 and session_id <> ?2 and (deleted_with = ?2 or (undo_with = ?2 and taken_at is null)) and ${inTime}`).bind(userId, root, now),
    env.DB.prepare(`${takeBack} where user_id = ?1 and session_id = ?2 and deleted_at is not null and ${inTime}`).bind(userId, root, now),
    env.DB.prepare("delete from cloud_session_edits where user_id = ? and title_sealed is null and pinned is null and snoozed_until is null and settled_at is null and deleted_at is null")
      .bind(userId),
  ]);
  return (result?.meta?.changes ?? 0) > 0;
}

/**
 * A `where` part that leaves out the deleted sessions of `table`, whichever
 * computer saved them: a lane that moved to a new computer keeps its chat ids,
 * and the old computer's copies list until the new one saves its own.
 */
export function notDeletedSql(table: "cloud_chat_copies" | "cloud_session_copies"): string {
  const id = table === "cloud_chat_copies" ? "chat_id" : "session_id";
  return `not exists (select 1 from cloud_session_edits e where e.user_id = ${table}.user_id and e.session_id = ${table}.${id} and e.deleted_at is not null)`;
}

/** Whether a client deleted this session and its computer has not done it yet. */
export async function sessionDeleted(env: Pick<CloudEnv, "DB">, userId: string, sessionId: string): Promise<boolean> {
  return await env.DB.prepare("select 1 from cloud_session_edits where user_id = ? and session_id = ? and deleted_at is not null limit 1")
    .bind(userId, sessionId).first() != null;
}

/** What the edit routes and the lists ask of a lane's rows: its own, and those of the computer that holds it, whose main checkout is filed under it. */
export function laneRowsSql(userId: string, laneId: string): { sql: string; binds: string[] } {
  return {
    sql: "(lane_id = ? or lower(machine_key) in (select lower(machine_key) from cloud_computers where user_id = ? and lane_id = ?))",
    binds: [laneId, userId, laneId],
  };
}

/** The stored name of a computer's main checkout (`laneService.ensurePrimaryLane`). */
const MAIN_CHECKOUT_LANE_NAME = "Primary";

/**
 * A DAEX Cloud computer is made for one lane; its main checkout is only the
 * clone that lane came from, and no list shows it. A chat started there before
 * the computer refused it is listed under the computer's lane, so a person
 * finds it and can delete it. The found lane is also written to its row, so a
 * lane's delete and its filters take the chat with the rest. A computer
 * started in the main checkout itself (a new project's first message) has that
 * as its lane, so its chats read by the name that lane was started with.
 */
export async function inComputerLane<T extends { machineKey: string; laneId: string | null; laneName: string | null; laneColor?: string | null }>(
  env: Pick<CloudEnv, "DB">,
  userId: string,
  table: "cloud_chat_copies" | "cloud_session_copies",
  rows: T[],
): Promise<T[]> {
  const stray = rows.filter((row) => row.laneName === MAIN_CHECKOUT_LANE_NAME);
  if (!stray.length) return rows;
  const computers = (await env.DB.prepare(`
    select lower(machine_key) as key, lane_id, lane_name from cloud_computers
    where user_id = ? and lane_id is not null and lower(machine_key) in (select value from json_each(?))
    order by deleted_at is null, created_at
  `).bind(userId, JSON.stringify([...new Set(stray.map((row) => row.machineKey.toLowerCase()))]))
    .all<{ key: string; lane_id: string; lane_name: string | null }>()).results ?? [];
  // A live computer with the key comes last, so it wins over a deleted one.
  const laneOf = new Map(computers.map((computer) => [computer.key, computer] as const));
  const moves = [...new Set(stray.map((row) => row.machineKey))].flatMap((machineKey) => {
    const lane = laneOf.get(machineKey.toLowerCase());
    const laneIds = [...new Set(stray.flatMap((row) => (row.machineKey === machineKey && row.laneId && row.laneId !== lane?.lane_id ? [row.laneId] : [])))];
    if (!lane || !laneIds.length) return [];
    return [env.DB.prepare(`update ${table} set lane_id = ? where user_id = ? and machine_key = ? and lane_id in (select value from json_each(?))`)
      .bind(lane.lane_id, userId, machineKey, JSON.stringify(laneIds))];
  });
  if (moves.length) await env.DB.batch(moves);
  return rows.map((row) => {
    const lane = row.laneName === MAIN_CHECKOUT_LANE_NAME ? laneOf.get(row.machineKey.toLowerCase()) : undefined;
    return lane ? { ...row, laneId: lane.lane_id, laneName: lane.lane_name ?? row.laneName, laneColor: null } : row;
  });
}

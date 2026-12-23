import {
  CLOUD_NATIVE_SUBAGENT_SPAWN_KIND,
  CLOUD_PATHS,
  CLOUD_PENDING_EDITS_MAX,
  CLOUD_SESSION_EDIT_MAX_IDS,
  type CloudPendingSessionEdit,
  type CloudPendingSessionEdits,
  type CloudSessionEdit,
  type CloudSessionEditResponse,
} from "./contract";
import type { CloudWaitUntil } from "./analytics";
import { deleteSavedChat, isoTimeOf, patchChatSummary, type CopyRow } from "./chats";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { dropChatFromMentionSnapshots } from "./mentionSnapshots";
import { sealJson, userKeys, type UserKeys } from "./seal";
import { deleteSessionCopy, patchSessionSummary, segmentsAfter } from "./sessionCopies";
import { editTitleAad, editValues, pendingValues, takeBackDelete, type EditRow, type SummaryPatch } from "./sessionEditRows";
import { logCloud, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";

/**
 * What a person does to a chat, CLI or shell of a DAEX Cloud computer that is
 * not awake (README, "Saved chats"): delete, rename, pin, snooze, settle a CLI.
 * Nothing wakes. The saved lists show the change at once, and the computer
 * does the same to its own session at its next wake (or right away, when it
 * turns out to be on: `nudge`). A delete there is a normal delete, so the chat
 * is in that computer's Recently deleted.
 *
 * With the computer deleted there is nothing left to tell: the saved copy
 * itself is changed, or deleted for good.
 */

const MAX_TITLE_CHARS = 300;
/** An edit whose computer is gone is finished here after a day: a computer being replaced has its key back by then. */
const ORPHAN_AFTER_MS = 24 * 60 * 60_000;
const ORPHANS_PER_TICK = 25;

/** The edit a request names, or null when it has none or one that doesn't check out. */
function readEdit(value: unknown): CloudSessionEdit | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const edit: CloudSessionEdit = {};
  if (record.title !== undefined) {
    const title = typeof record.title === "string" ? record.title.trim().slice(0, MAX_TITLE_CHARS) : "";
    if (!title) return null;
    edit.title = title;
  }
  for (const key of ["pinned", "deleted", "settled"] as const) {
    if (record[key] === undefined) continue;
    if (typeof record[key] !== "boolean") return null;
    edit[key] = record[key];
  }
  if (record.snoozedUntil !== undefined) {
    const until = isoTimeOf(record.snoozedUntil);
    if (record.snoozedUntil !== null && !until) return null;
    edit.snoozedUntil = until;
  }
  return Object.keys(edit).length ? edit : null;
}

/** The account's computer that answers to this key now; null when it was deleted. */
async function liveComputer(env: CloudEnv, userId: string, machineKey: string): Promise<ComputerRow | null> {
  return await env.DB.prepare(`
    select * from cloud_computers where user_id = ? and lower(machine_key) = lower(?) and deleted_at is null and mac_delete_after_save_at is null limit 1
  `).bind(userId, machineKey).first<ComputerRow>();
}

/**
 * The chat and every saved subagent below it, the chat first. A live delete
 * takes the same ones (`chatDeleteCascade.ts`). Copies of any computer count:
 * a moved lane's are still the old one's until the new one saves its own.
 */
async function withSubagents(env: CloudEnv, userId: string, chatId: string): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    with recursive below(id) as (
      select ?
      union
      select c.chat_id from cloud_chat_copies c join below b on c.parent_chat_id = b.id
      where c.user_id = ? and c.spawn_kind in ('subagent', '${CLOUD_NATIVE_SUBAGENT_SPAWN_KIND}')
    ) select id from below
  `).bind(chatId, userId).all<{ id: string }>()).results ?? [];
  return [chatId, ...rows.map((row) => row.id).filter((id) => id !== chatId)];
}

async function deleteCopies(env: CloudEnv, userId: string, machineKey: string, sessionId: string): Promise<boolean> {
  const chat = await deleteSavedChat(env, userId, machineKey, sessionId, { followMove: false });
  const session = await deleteSessionCopy(env, userId, machineKey, sessionId);
  return chat || session;
}

/** The computers whose saved copies hold this session: its own, and the one its lane moved from. */
async function copyKeys(env: CloudEnv, userId: string, sessionId: string): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    select machine_key from cloud_chat_copies where user_id = ? and chat_id = ?
    union select machine_key from cloud_session_copies where user_id = ? and session_id = ?
  `).bind(userId, sessionId, userId, sessionId).all<{ machine_key: string }>()).results ?? [];
  return rows.map((row) => row.machine_key);
}

/** Marks each session, and its subagents with it, as deleted for the computer to do. */
async function markDeleted(env: CloudEnv, userId: string, machineKey: string, sessionIds: string[], now: number): Promise<void> {
  for (const root of sessionIds) {
    const ids = await withSubagents(env, userId, root);
    await env.DB.batch(ids.flatMap((id) => [
      env.DB.prepare(`
        insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, deleted_with, updated_at) values (?, ?, ?, ?, ?, ?)
        on conflict (user_id, machine_key, session_id) do update set
          deleted_with = case when excluded.deleted_with is null or deleted_at is null then excluded.deleted_with else deleted_with end,
          deleted_at = coalesce(deleted_at, excluded.deleted_at),
          applied_at = null,
          updated_at = max(updated_at + 1, excluded.updated_at)
      `).bind(userId, machineKey, id, now, id === root ? null : root, now),
      // A message waiting for a deleted chat would only wake the computer to be refused.
      env.DB.prepare("delete from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ?").bind(userId, machineKey, id),
    ]));
    for (const id of ids) await dropChatFromMentionSnapshots(env, userId, machineKey, id, now);
  }
}

/** The saved rows of these sessions, chats and CLI or shell copies. */
async function savedRows(env: CloudEnv, userId: string, machineKey: string, sessionIds: string[]) {
  const ids = JSON.stringify(sessionIds);
  const [chats, sessions] = await Promise.all([
    env.DB.prepare("select * from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id in (select value from json_each(?))")
      .bind(userId, machineKey, ids).all<CopyRow>(),
    env.DB.prepare("select user_id, machine_key, session_id, summary_sealed from cloud_session_copies where user_id = ? and machine_key = ? and session_id in (select value from json_each(?))")
      .bind(userId, machineKey, ids).all<{ user_id: string; machine_key: string; session_id: string; summary_sealed: string | null }>(),
  ]);
  return { chats: chats.results ?? [], sessions: sessions.results ?? [] };
}

/** `POST /cloud/chats/:machine/edits`. */
async function handleEdit(request: Request, env: CloudEnv, userId: string, machineKey: string, now: number, nudge: (computer: ComputerRow) => void): Promise<Response> {
  const body = await readJson(request);
  const edit = readEdit(body?.edit);
  const named: unknown[] = Array.isArray(body?.sessionIds) ? body.sessionIds : [];
  const sessionIds = [...new Set(named.filter((id): id is string => typeof id === "string" && ROW_ID.test(id)))];
  if (!edit || !sessionIds.length || sessionIds.length > CLOUD_SESSION_EDIT_MAX_IDS) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const answer = (ids: string[]) => {
    logCloud("cloud.sessions_edited", { userId, machineKey, fields: Object.keys(edit).join(","), requested: sessionIds.length, changed: ids.length });
    return json({ ok: true, sessionIds: ids } satisfies CloudSessionEditResponse);
  };
  if (edit.deleted === false) {
    const undone: string[] = [];
    for (const id of sessionIds) if (await takeBackDelete(env, userId, machineKey, id, now)) undone.push(id);
    return answer(undone);
  }

  const computer = await liveComputer(env, userId, machineKey);
  if (edit.deleted) {
    if (computer) {
      await markDeleted(env, userId, machineKey, sessionIds, now);
      nudge(computer);
      return answer(sessionIds);
    }
    const gone: string[] = [];
    for (const id of sessionIds) {
      const [own, ...subagents] = await withSubagents(env, userId, id);
      for (const subagent of subagents) await deleteCopies(env, userId, machineKey, subagent);
      if (await deleteCopies(env, userId, machineKey, own!)) gone.push(id);
    }
    return answer(gone);
  }

  const keys = await userKeys(env, userId, now);
  if (!keys) return fail("unavailable", "Saved chats aren't available right now. Try again soon.", 503);
  const { chats, sessions } = await savedRows(env, userId, machineKey, sessionIds);
  const settledAt = edit.settled === undefined ? undefined : edit.settled ? now : 0;
  const patch: SummaryPatch = {
    ...(edit.title !== undefined ? { title: edit.title } : {}),
    ...(edit.pinned !== undefined ? { pinned: edit.pinned } : {}),
    ...(edit.snoozedUntil !== undefined ? { snoozedUntil: edit.snoozedUntil } : {}),
    ...(settledAt !== undefined ? { settledAt: settledAt ? new Date(settledAt).toISOString() : null } : {}),
  };
  // Two devices at once: the edit row has the last word, so the saved row takes what that says.
  const patchOf = (id: string) => async (): Promise<SummaryPatch> => (computer ? await pendingValues(env, keys, userId, machineKey, id) : patch);
  const chatIds = new Set(chats.map((row) => row.chat_id));
  // The computer hears of it before the saved row shows it, so a change a client sees is never one the computer misses.
  if (computer) {
    await env.DB.batch(await Promise.all(sessionIds.map(async (id) => env.DB.prepare(`
      insert into cloud_session_edits (user_id, machine_key, session_id, title_sealed, pinned, snoozed_until, settled_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (user_id, machine_key, session_id) do update set
        title_sealed = coalesce(excluded.title_sealed, title_sealed), pinned = coalesce(excluded.pinned, pinned),
        snoozed_until = coalesce(excluded.snoozed_until, snoozed_until), settled_at = coalesce(excluded.settled_at, settled_at),
        applied_at = null,
        updated_at = max(updated_at + 1, excluded.updated_at)
    `).bind(
      userId, machineKey, id,
      edit.title !== undefined ? await sealJson(keys, editTitleAad(userId, id), edit.title) : null,
      edit.pinned === undefined ? null : edit.pinned ? 1 : 0,
      edit.snoozedUntil === undefined ? null : edit.snoozedUntil ? Date.parse(edit.snoozedUntil) : 0,
      settledAt ?? null,
      now,
    ))));
  }
  if (settledAt !== undefined && chatIds.size) {
    await env.DB.prepare("update cloud_chat_copies set settled_at = ? where user_id = ? and machine_key = ? and chat_id in (select value from json_each(?))")
      .bind(settledAt || null, userId, machineKey, JSON.stringify([...chatIds])).run();
  }
  for (const row of chats) await patchChatSummary(env, keys, row, patchOf(row.chat_id));
  for (const row of sessions) await patchSessionSummary(env, keys, row, patchOf(row.session_id));
  if (computer) nudge(computer);
  return answer(computer ? sessionIds : [...chatIds, ...sessions.map((row) => row.session_id)]);
}

/** `GET /cloud/chats/:machine/edits`: what the computer has yet to do. A subagent goes with the chat it was deleted with. */
async function handlePending(env: CloudEnv, keys: UserKeys, userId: string, machineKey: string): Promise<Response> {
  const rows = (await env.DB.prepare(`
    select * from cloud_session_edits where user_id = ? and machine_key = ? and (deleted_with is null or deleted_at is null) order by updated_at limit ?
  `).bind(userId, machineKey, CLOUD_PENDING_EDITS_MAX).all<EditRow>()).results ?? [];
  const edits = await Promise.all(rows.map(async (row): Promise<CloudPendingSessionEdit> => {
    const base = { sessionId: row.session_id, updatedAt: row.updated_at };
    return row.deleted_at != null ? { ...base, deleted: true } : { ...base, ...await editValues(keys, row) };
  }));
  return json({ edits } satisfies CloudPendingSessionEdits);
}

/** Ends one edit its computer has done (or can't: it is gone). A change made since stays for the next read. */
async function finishEdit(env: CloudEnv, userId: string, machineKey: string, sessionId: string, updatedAt: number, now: number): Promise<void> {
  // Marked first: from here an undo finds nothing to take back, while the copies below go.
  const row = await env.DB.prepare("update cloud_session_edits set applied_at = ? where user_id = ? and machine_key = ? and session_id = ? and updated_at = ? returning *")
    .bind(now, userId, machineKey, sessionId, updatedAt).first<EditRow>();
  if (!row) return;
  if (row.deleted_at != null) {
    // The copies go first: once the edit is gone, nothing hides them.
    const subagents = (await env.DB.prepare("select session_id from cloud_session_edits where user_id = ? and machine_key = ? and deleted_with = ?")
      .bind(userId, machineKey, sessionId).all<{ session_id: string }>()).results ?? [];
    for (const id of [...subagents.map((entry) => entry.session_id), sessionId]) {
      for (const key of await copyKeys(env, userId, id)) await deleteCopies(env, userId, key, id);
    }
  }
  await env.DB.batch([
    env.DB.prepare("delete from cloud_session_edits where user_id = ? and machine_key = ? and deleted_with = ? and deleted_at is not null").bind(userId, machineKey, row.deleted_at != null ? sessionId : ""),
    env.DB.prepare("delete from cloud_session_edits where user_id = ? and machine_key = ? and session_id = ? and updated_at = ?").bind(userId, machineKey, sessionId, updatedAt),
  ]);
}

/** `POST /cloud/chats/:machine/edits/applied`, from the computer. */
async function handleApplied(request: Request, env: CloudEnv, userId: string, machineKey: string, now: number): Promise<Response> {
  const body = await readJson(request);
  const applied: unknown[] = Array.isArray(body?.applied) ? body.applied.slice(0, CLOUD_PENDING_EDITS_MAX) : [];
  for (const entry of applied) {
    const { sessionId, updatedAt } = (entry ?? {}) as { sessionId?: unknown; updatedAt?: unknown };
    if (typeof sessionId !== "string" || !ROW_ID.test(sessionId) || typeof updatedAt !== "number") continue;
    await finishEdit(env, userId, machineKey, sessionId, updatedAt, now);
  }
  return json({ ok: true });
}

/** The edit routes under `/cloud/chats/:machine/edits`, or null for any other path. `nudge` tells a computer that is on to do them now. */
export async function routeSessionEdits(
  request: Request,
  path: string,
  env: CloudEnv,
  userId: string,
  now: number,
  waitUntil: CloudWaitUntil,
  nudge: (computer: ComputerRow) => Promise<void>,
): Promise<Response | null> {
  const [machineKey, name, step, ...rest] = segmentsAfter(path, CLOUD_PATHS.chats);
  if (name !== "edits" || rest.length || !machineKey || !ROW_ID.test(machineKey)) return null;
  if (step === "applied" && request.method === "POST") return handleApplied(request, env, userId, machineKey, now);
  if (step !== undefined) return null;
  if (request.method === "POST") {
    return handleEdit(request, env, userId, machineKey, now, (computer) => {
      const told = nudge(computer).catch((error: unknown) => {
        // Not lost: the computer reads its edits at its next wake or start.
        logCloud("cloud.session_edit_nudge_failed", { userId, instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
      });
      waitUntil?.(told);
    });
  }
  if (request.method !== "GET") return null;
  const keys = await userKeys(env, userId, now);
  return keys ? handlePending(env, keys, userId, machineKey) : fail("unavailable", "Saved chats aren't available right now. Try again soon.", 503);
}

/** The minute tick: finishes the edits whose computer was deleted before it could do them, so a deleted chat's copy goes too. */
export async function finishOrphanedSessionEdits(env: CloudEnv, now: number): Promise<number> {
  const rows = (await env.DB.prepare(`
    select user_id, machine_key, session_id, updated_at from cloud_session_edits e
    where updated_at < ? and deleted_with is null and not exists (
      select 1 from cloud_computers c where c.user_id = e.user_id and lower(c.machine_key) = lower(e.machine_key) and c.deleted_at is null
    ) order by updated_at limit ?
  `).bind(now - ORPHAN_AFTER_MS, ORPHANS_PER_TICK).all<Pick<EditRow, "user_id" | "machine_key" | "session_id" | "updated_at">>()).results ?? [];
  for (const row of rows) {
    await finishEdit(env, row.user_id, row.machine_key, row.session_id, row.updated_at, now).catch((error: unknown) => {
      reportCloudFailure("cloud.session_edit_cleanup_failed", { userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
    });
  }
  return rows.length;
}

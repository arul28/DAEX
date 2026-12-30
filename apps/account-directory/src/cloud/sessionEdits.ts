import {
  CLOUD_NATIVE_SUBAGENT_SPAWN_KIND,
  CLOUD_PATHS,
  CLOUD_PENDING_EDITS_MAX,
  CLOUD_SESSION_EDIT_MAX_IDS,
  cloudWorkGroupOf,
  type CloudPendingSessionEdit,
  type CloudPendingSessionEdits,
  type CloudSessionEdit,
  type CloudSessionEditResponse,
} from "./contract";
import type { CloudWaitUntil } from "./analytics";
import { deleteSavedChat, isoTimeOf, leadStaysOpen, patchChatSummary, savedLeadIds, unavailable, type CopyRow } from "./chats";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { dropChatFromMentionSnapshots } from "./mentionSnapshots";
import { deleteCapsule } from "./forkCapsules";
import type { CloudProvider } from "./provider";
import { LAUNCHED_CHATS_SQL, SAVED_RUNNER_OWNERS_SQL, borrowedNotReleased, chatsOnOwnMachines, releaseBorrowedComputersForChats, type RunnerReleaseRuntime } from "./runnerComputers";
import { userKeys, type UserKeys } from "./seal";
import { callingComputer, deleteSessionCopy, patchSessionSummary, segmentsAfter, subagentSessionIdsUnder } from "./sessionCopies";
import { editValues, openEditText, pendingValues, sealEditText, showPendingSettles, takeBackDelete, type EditRow, type EditText, type SummaryPatch } from "./sessionEditRows";
import { logCloud, reportCloudFailure, workedSinceMoveSql, type CloudEnv, type ComputerRow } from "./store";

/**
 * What a person does to a chat, CLI or shell of a DAEX Cloud computer that is
 * not awake (README, "Saved chats"): delete, rename, pin, snooze, group, settle a CLI.
 * Nothing wakes. The saved lists show the change at once, and the computer
 * does the same to its own session at its next wake (or right away, when it
 * turns out to be on: `nudge`). A delete there is a normal delete, so the chat
 * is in that computer's Recently deleted.
 *
 * The computer takes a delete when it reads it: from then on an undo is too
 * late here, and the chat is restored on the computer instead.
 *
 * With the computer deleted there is nothing left to tell: the saved copy
 * itself is changed, or deleted for good. Only a client whose person was told
 * so (`permanent`) gets that delete.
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
  if (record.permanent === true && edit.deleted) edit.permanent = true;
  if (record.snoozedUntil !== undefined) {
    const until = isoTimeOf(record.snoozedUntil);
    if (record.snoozedUntil !== null && !until) return null;
    edit.snoozedUntil = until;
  }
  if (record.workGroup !== undefined) {
    const workGroup = cloudWorkGroupOf(record.workGroup);
    if (workGroup === undefined) return null;
    edit.workGroup = workGroup;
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
async function withSubagents(env: CloudEnv, userId: string, chatId: string, now: number): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    with recursive below(id) as (
      select ?
      union
      select c.chat_id from cloud_chat_copies c join below b on c.parent_chat_id = b.id
      where c.user_id = ? and c.spawn_kind in ('subagent', '${CLOUD_NATIVE_SUBAGENT_SPAWN_KIND}')
    ) select id from below
  `).bind(chatId, userId).all<{ id: string }>()).results ?? [];
  const chatIds = [chatId, ...rows.map((row) => row.id).filter((id) => id !== chatId)];
  const cliSubagentIds = await subagentSessionIdsUnder(env, userId, chatIds, now);
  return [...new Set([...chatIds, ...cliSubagentIds])];
}

async function deleteCopies(env: CloudEnv, userId: string, machineKey: string, sessionId: string): Promise<boolean> {
  const chat = await deleteSavedChat(env, userId, machineKey, sessionId, { followMove: false });
  // Only a confirmed session deletion retires a CLI's committed history
  // and any abandoned upload. Removing just its saved screen must leave
  // both the conversation and the computer's cleanup hold intact.
  if (!chat && !await deleteCapsule(env, userId, machineKey, sessionId, { onlyCli: true })) {
    throw new Error("The CLI history changed while deleting the session. Try again.");
  }
  const session = await deleteSessionCopy(env, userId, machineKey, sessionId);
  return chat || session;
}

/** The computers whose saved copies hold this session: its own, and the one its lane moved from. */
async function copyKeys(env: CloudEnv, userId: string, sessionId: string): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    select machine_key from cloud_chat_copies where user_id = ? and chat_id = ?
    union select machine_key from cloud_session_copies where user_id = ? and session_id = ?
    union select machine_key from cloud_fork_capsules where user_id = ? and chat_id = ?
      and (session_kind = 'cli' or (session_kind is null and committed_at is null and pending_r2_key is not null))
  `).bind(userId, sessionId, userId, sessionId, userId, sessionId).all<{ machine_key: string }>()).results ?? [];
  return rows.map((row) => row.machine_key);
}

/**
 * The subagents of this chat that can be in another project than its own. A
 * lane is in one project, so one saved from the chat's repository and lane is
 * not. Another lane can be in a second folder of the repository, which is a
 * project too. A provider's native subagent is no chat of its own.
 */
async function maybeInOtherProjects(env: CloudEnv, userId: string, chatId: string, ids: string[]): Promise<Set<string>> {
  const rows = (await env.DB.prepare(`
    select item.id from (
      select c.chat_id as id, c.project_key, c.lane_id from cloud_chat_copies c
      where c.user_id = ?1 and c.chat_id <> ?2 and c.chat_id in (select value from json_each(?3)) and c.spawn_kind is not '${CLOUD_NATIVE_SUBAGENT_SPAWN_KIND}'
      union
      select s.session_id as id, s.project_key, s.lane_id from cloud_session_copies s
      where s.user_id = ?1 and s.kind = 'cli' and s.session_id <> ?2 and s.session_id in (select value from json_each(?3))
    ) item
    where not exists (select 1 from (
      select project_key, lane_id from cloud_chat_copies where user_id = ?1 and chat_id = ?2
      union select project_key, lane_id from cloud_session_copies where user_id = ?1 and session_id = ?2
    ) own where own.project_key = item.project_key and own.lane_id = item.lane_id)
  `).bind(userId, chatId, JSON.stringify(ids)).all<{ id: string }>()).results ?? [];
  return new Set(rows.map((row) => row.id));
}

/** Marks each session, and its subagents with it, as deleted for the computer to do. One on another computer that is still there, or on the person's own machine, goes on. Returns all marked session ids. */
async function markDeleted(env: CloudEnv, userId: string, machineKey: string, sessionIds: string[], now: number): Promise<string[]> {
  const allIds: string[] = [];
  for (const root of sessionIds) {
    const members = await withSubagents(env, userId, root, now);
    const stays = await subagentsElsewhere(env, userId, members, root, machineKey);
    const ids = members.filter((id) => id === root || !stays.has(id));
    allIds.push(...ids);
    // Read now: at its next wake the computer can remove the copies before it answers for the delete.
    const elsewhere = ids.length > 1 ? await maybeInOtherProjects(env, userId, root, ids) : new Set<string>();
    await env.DB.batch(ids.flatMap((id) => [
      env.DB.prepare(`
        insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, deleted_with, other_project, updated_at) values (?, ?, ?, ?, ?, ?, ?)
        on conflict (user_id, machine_key, session_id) do update set
          deleted_with = case when excluded.deleted_with is null or deleted_at is null then excluded.deleted_with else deleted_with end,
          other_project = case when excluded.deleted_with is null or deleted_at is null then excluded.other_project else other_project end,
          taken_at = case when deleted_at is null then null else taken_at end,
          updated_at = case when deleted_at is null then max(updated_at + 1, excluded.updated_at) else updated_at end,
          deleted_at = coalesce(deleted_at, excluded.deleted_at)
      `).bind(userId, machineKey, id, now, id === root ? null : root, elsewhere.has(id) ? 1 : null, now),
      // A message waiting for a deleted chat would only wake the computer to be refused.
      env.DB.prepare("delete from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ?").bind(userId, machineKey, id),
    ]));
    for (const id of ids) await dropChatFromMentionSnapshots(env, userId, machineKey, id, now);
  }
  return [...new Set(allIds)];
}

/**
 * Subset of `chatIds` that are known cloud chats or agent CLI sessions (saved
 * here, or started by a non-runner launch on `instanceId`). Keeps a malformed edit
 * request naming a purely local chat id from touching that local chat's runner.
 */
async function knownCloudChatIds(env: CloudEnv, userId: string, chatIds: readonly string[], instanceId: string | null): Promise<string[]> {
  if (chatIds.length === 0) return [];
  const idsJson = JSON.stringify(chatIds);
  const rows = (await env.DB.prepare(`
    select chat_id from ${SAVED_RUNNER_OWNERS_SQL} where user_id = ?1 and chat_id in (select value from json_each(?2))
    union
    select chat_id from ${LAUNCHED_CHATS_SQL} where user_id = ?1 and instance_id = ?3 and chat_id in (select value from json_each(?2))
  `).bind(userId, idsJson, instanceId).all<{ chat_id: string }>()).results ?? [];
  return rows.map((row) => row.chat_id);
}

/** The saved rows of these sessions, chats and CLI or shell copies. No `machineKey`: wherever they are saved. */
async function savedRows(env: CloudEnv, userId: string, machineKey: string | null, sessionIds: string[]) {
  const ids = JSON.stringify(sessionIds);
  const [chats, sessions] = await Promise.all([
    env.DB.prepare("select * from cloud_chat_copies where user_id = ? and machine_key = coalesce(?, machine_key) and chat_id in (select value from json_each(?))")
      .bind(userId, machineKey, ids).all<CopyRow>(),
    env.DB.prepare("select user_id, machine_key, session_id, summary_sealed from cloud_session_copies where user_id = ? and machine_key = coalesce(?, machine_key) and session_id in (select value from json_each(?))")
      .bind(userId, machineKey, ids).all<{ user_id: string; machine_key: string; session_id: string; summary_sealed: string | null }>(),
  ]);
  return { chats: chats.results ?? [], sessions: sessions.results ?? [] };
}

/**
 * The live computers that hold any of these sessions now, for ones whose named computer is gone: one that saved them
 * too, as a lane moves with its chats, or the one that took a saved copy's computer's place in a size change
 * (`cloud_computer_moves`) and has not saved them yet. One with later work on the old one never went along: each change
 * of size asks that of the computer it left, as work on another one says nothing of it.
 * On more than one, the one it worked on or moved to last. `notOn`: only of sessions that are not on this computer.
 * `materialized`: the person's saved copies are read once, not again for each change of size.
 */
async function movedTo(env: CloudEnv, userId: string, sessionIds: string[], notOn = ""): Promise<Map<string, string>> {
  const rows = (await env.DB.prepare(`
    with recursive copies(id, instance_id, machine_key, last_activity_at) as materialized (
      select chat_id, instance_id, machine_key, last_activity_at from cloud_chat_copies where user_id = ?1 and chat_id in (select value from json_each(?2))
      union all
      select session_id, instance_id, machine_key, last_activity_at from cloud_session_copies where user_id = ?1 and session_id in (select value from json_each(?2))
    ), held(id, instance_id, machine_key, came_at) as (
      select id, instance_id, machine_key, coalesce(last_activity_at, 0) from copies
      union
      select held.id, m.target_instance_id, null, m.created_at from held
      join cloud_computer_moves m on m.source_instance_id = held.instance_id and m.user_id = ?1
      where not exists (select 1 from copies k where k.id = held.id and k.instance_id = m.source_instance_id and ${workedSinceMoveSql("m.created_at")})
    )
    select held.id, c.machine_key from held
    join cloud_computers c on c.user_id = ?1 and c.machine_key is not null and c.deleted_at is null and c.mac_delete_after_save_at is null
      and (c.instance_id = held.instance_id or lower(c.machine_key) = lower(held.machine_key))
    group by held.id, c.machine_key order by max(held.came_at), max(c.created_at)
  `).bind(userId, JSON.stringify(sessionIds)).all<{ id: string; machine_key: string }>()).results ?? [];
  const here = new Set(rows.flatMap((row) => (row.machine_key.toLowerCase() === notOn.toLowerCase() ? [row.id] : [])));
  return new Map(rows.flatMap((row) => (here.has(row.id) ? [] : [[row.id, row.machine_key] as const])));
}

/**
 * Of a chat and its subagents (`members`), the subagents that a delete of the chat `root` leaves alone: they live on another
 * computer that is still there, or on one of the person's own machines without the chat. `machineKey`: the chat's computer,
 * when the delete is for it to do.
 */
async function subagentsElsewhere(env: CloudEnv, userId: string, members: string[], root: string, machineKey?: string): Promise<Set<string>> {
  const subagents = members.filter((id) => id !== root);
  if (!subagents.length) return new Set();
  const [onComputers, onOwnMachines] = await Promise.all([
    movedTo(env, userId, subagents, machineKey),
    copyKeys(env, userId, root).then((keys) => chatsOnOwnMachines(env, userId, subagents, keys)),
  ]);
  return new Set([...onComputers.keys(), ...onOwnMachines]);
}

/** `POST /cloud/chats/:machine/edits`. */
async function handleEdit(
  request: Request,
  env: CloudEnv,
  userId: string,
  machineKey: string,
  now: number,
  nudge: (computer: ComputerRow) => void,
  runtime: RunnerReleaseRuntime,
): Promise<Response> {
  const body = await readJson(request);
  const edit = readEdit(body?.edit);
  const named: unknown[] = Array.isArray(body?.sessionIds) ? body.sessionIds : [];
  const sessionIds = [...new Set(named.filter((id): id is string => typeof id === "string" && ROW_ID.test(id)))];
  if (!edit || !sessionIds.length || sessionIds.length > CLOUD_SESSION_EDIT_MAX_IDS) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const keys = edit.deleted === undefined ? await userKeys(env, userId, now) : null;
  if (edit.deleted === undefined && !keys) return unavailable();

  // Each session is changed where it lives now.
  const own = await liveComputer(env, userId, machineKey);
  const moved = own ? new Map<string, string>() : await movedTo(env, userId, sessionIds);
  const here = sessionIds.filter((id) => !moved.has(id));
  const targets: Array<{ computer: ComputerRow | null; key: string; ids: string[] }> = [{ computer: own, key: machineKey, ids: here }];
  for (const key of new Set(moved.values())) {
    targets.push({ computer: await liveComputer(env, userId, key), key, ids: sessionIds.filter((id) => moved.get(id) === key) });
  }
  if (edit.settled || edit.snoozedUntil) {
    // A Lead stays open: the edit is refused for it as a whole, and goes on for the others.
    for (const target of targets) {
      const leads = await savedLeadIds(env, userId, target.ids, target.key, now);
      if (!leads) return unavailable();
      target.ids = target.ids.filter((id) => !leads.has(id));
    }
    if (!targets.some((target) => target.ids.length)) return leadStaysOpen();
  }
  // Asked of every target, the one a lane moved to as well: it can be deleted by now too.
  if (edit.deleted && !edit.permanent && targets.some((target) => !target.computer && target.ids.length)) {
    return fail("computer_gone", "This chat's computer was deleted, so deleting the chat can't be undone. Delete it again to confirm.", 409);
  }
  const changed: string[] = [];
  let notReleased = false;
  for (const { computer, key, ids } of targets) {
    if (!ids.length) continue;
    if (edit.deleted !== undefined) {
      const done = await editDelete(env, userId, computer, key, ids, edit.deleted, now, runtime);
      changed.push(...done.changed);
      if (done.notReleased) notReleased = true;
    } else changed.push(...await editValuesOf(env, keys!, userId, computer, key, ids, edit, now, key !== machineKey));
    if (computer && edit.deleted !== false) nudge(computer);
  }
  logCloud("cloud.sessions_edited", { userId, machineKey, fields: Object.keys(edit).join(","), requested: sessionIds.length, changed: changed.length, moved: moved.size });
  // An app reads a session that the answer leaves out as "already gone". The next try deletes what is left.
  if (notReleased) return borrowedNotReleased();
  return json({ ok: true, sessionIds: changed } satisfies CloudSessionEditResponse);
}

/** Deletes the computers these deleted sessions borrowed. False when that could not be read or marked. */
function releaseBorrowed(
  env: CloudEnv,
  userId: string,
  sessionIds: readonly string[],
  own: { instanceId: string | null; machineKey: string },
  runtime: RunnerReleaseRuntime,
): Promise<boolean> {
  return releaseBorrowedComputersForChats(env, userId, () => knownCloudChatIds(env, userId, sessionIds, own.instanceId), { ...runtime, exclude: own });
}

/**
 * Deletes, or takes back the delete of, sessions of one computer; null when it is gone and only their copies are left.
 * `notReleased`: some stay, because what they borrowed could not be given back.
 */
async function editDelete(
  env: CloudEnv,
  userId: string,
  computer: ComputerRow | null,
  machineKey: string,
  sessionIds: string[],
  deleted: boolean,
  now: number,
  runtime: RunnerReleaseRuntime,
): Promise<{ changed: string[]; notReleased: boolean }> {
  if (deleted && computer) {
    const deletedIds = await markDeleted(env, userId, machineKey, sessionIds, now);
    // The computer may sleep until its next wake: borrowed computers go right now. When this
    // fails, the computer deletes them itself with the chat, or they go when it is deleted.
    await releaseBorrowed(env, userId, deletedIds, { instanceId: computer.instance_id, machineKey }, runtime);
    return { changed: sessionIds, notReleased: false };
  }
  const changed: string[] = [];
  let notReleased = false;
  for (const id of sessionIds) {
    if (!deleted) {
      if (await takeBackDelete(env, userId, id, now)) changed.push(id);
      continue;
    }
    // The chat last: one that fails part way is still listed, and can be deleted again.
    let gone = false;
    const members = await withSubagents(env, userId, id, now);
    // No computer is left to do it later, and these copies are how a next try finds what was borrowed.
    if (!await releaseBorrowed(env, userId, members, { instanceId: null, machineKey }, runtime)) {
      notReleased = true;
      continue;
    }
    // A subagent that lives elsewhere goes on: its copy says where, and what it borrowed is its own.
    const elsewhere = await subagentsElsewhere(env, userId, members, id);
    for (const member of members.filter((entry) => !elsewhere.has(entry)).reverse()) {
      for (const key of await copyKeys(env, userId, member)) {
        if (await deleteCopies(env, userId, key, member) && member === id) gone = true;
      }
    }
    if (gone) changed.push(id);
  }
  return { changed, notReleased };
}

/**
 * The edit of each session with these words, merged into the words it waits with: two devices at once lose
 * neither's. An edit read here and finished by its computer before this writes is never made again.
 */
async function writeEdits(env: CloudEnv, keys: UserKeys, userId: string, machineKey: string, sessionIds: string[], text: EditText, edit: CloudSessionEdit, settledAt: number | undefined, now: number): Promise<void> {
  const setsText = Object.keys(text).length > 0;
  let left = sessionIds;
  for (let attempt = 0; attempt < 5 && left.length; attempt += 1) {
    const held = new Map(!setsText ? [] : ((await env.DB.prepare(`
      select user_id, session_id, title_sealed from cloud_session_edits where user_id = ? and machine_key = ? and session_id in (select value from json_each(?))
    `).bind(userId, machineKey, JSON.stringify(left)).all<Pick<EditRow, "user_id" | "session_id" | "title_sealed">>()).results ?? []).map((row) => [row.session_id, row] as const));
    const written = await env.DB.batch(await Promise.all(left.map(async (id) => {
      const row = held.get(id);
      const values = [
        setsText ? await sealEditText(keys, userId, id, { ...(row ? await openEditText(keys, row) : {}), ...text }) : null,
        edit.pinned === undefined ? null : edit.pinned ? 1 : 0,
        edit.snoozedUntil === undefined ? null : edit.snoozedUntil ? Date.parse(edit.snoozedUntil) : 0,
        settledAt ?? null,
        now,
      ];
      if (row) {
        return env.DB.prepare(`
          update cloud_session_edits set
            title_sealed = ?, pinned = coalesce(?, pinned), snoozed_until = coalesce(?, snoozed_until), settled_at = coalesce(?, settled_at),
            updated_at = max(updated_at + 1, ?)
          where user_id = ? and machine_key = ? and session_id = ? and title_sealed is ?
        `).bind(...values, userId, machineKey, id, row.title_sealed);
      }
      return env.DB.prepare(`
        insert into cloud_session_edits (user_id, machine_key, session_id, title_sealed, pinned, snoozed_until, settled_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)
        on conflict (user_id, machine_key, session_id) do update set
          pinned = coalesce(excluded.pinned, pinned), snoozed_until = coalesce(excluded.snoozed_until, snoozed_until),
          settled_at = coalesce(excluded.settled_at, settled_at), updated_at = max(updated_at + 1, excluded.updated_at)
        where excluded.title_sealed is null
      `).bind(userId, machineKey, id, ...values);
    })));
    left = left.filter((_id, index) => (written[index]?.meta?.changes ?? 0) === 0);
  }
  if (left.length) throw new Error("session edits kept changing");
}

/** Renames, pins, snoozes, groups or settles sessions of one computer; null when it is gone and only their copies are left. */
async function editValuesOf(env: CloudEnv, keys: UserKeys, userId: string, computer: ComputerRow | null, machineKey: string, sessionIds: string[], edit: CloudSessionEdit, now: number, moved: boolean): Promise<string[]> {
  // Moved here from a computer that is gone: until this one saves them, the lists show the copies that one left.
  const { chats, sessions } = await savedRows(env, userId, computer && !moved ? machineKey : null, sessionIds);
  const settledAt = edit.settled === undefined ? undefined : edit.settled ? now : 0;
  const text: EditText = {
    ...(edit.title !== undefined ? { title: edit.title } : {}),
    ...(edit.workGroup !== undefined ? { workGroup: edit.workGroup } : {}),
  };
  const patch: SummaryPatch = {
    ...text,
    ...(edit.pinned !== undefined ? { pinned: edit.pinned } : {}),
    ...(edit.snoozedUntil !== undefined ? { snoozedUntil: edit.snoozedUntil } : {}),
    ...(settledAt !== undefined ? { settledAt: settledAt ? new Date(settledAt).toISOString() : null } : {}),
  };
  // Two devices at once: the edit row has the last word, so the saved row takes what that says.
  const patchOf = (id: string) => async (): Promise<SummaryPatch> => (computer ? await pendingValues(env, keys, userId, machineKey, id) : patch);
  // The computer hears of it before the saved row shows it, so a change a client sees is never one the computer misses.
  if (computer) await writeEdits(env, keys, userId, machineKey, sessionIds, text, edit, settledAt, now);
  if (settledAt !== undefined && computer) {
    await showPendingSettles(env, userId, machineKey, chats.map((row) => row.chat_id), [...new Set(chats.map((row) => row.machine_key))]);
  } else if (settledAt !== undefined && chats.length) {
    await env.DB.prepare("update cloud_chat_copies set settled_at = ? where user_id = ? and machine_key in (select value from json_each(?)) and chat_id in (select value from json_each(?))")
      .bind(settledAt || null, userId, JSON.stringify([...new Set(chats.map((row) => row.machine_key))]), JSON.stringify([...new Set(chats.map((row) => row.chat_id))])).run();
  }
  const shown = new Set<string>();
  for (const row of chats) if (await patchChatSummary(env, keys, row, patchOf(row.chat_id))) shown.add(row.chat_id);
  for (const row of sessions) if (await patchSessionSummary(env, keys, row, patchOf(row.session_id))) shown.add(row.session_id);
  // With a computer the edit itself is kept, and its next save shows it; without one, the saved row is all there is.
  return computer ? sessionIds : [...shown];
}

/** `GET /cloud/chats/:machine/edits`: what the computer has yet to do. A subagent goes with the chat it was deleted with. */
async function handlePending(env: CloudEnv, keys: UserKeys, userId: string, machineKey: string, after: string, now: number): Promise<Response> {
  // The deletes of this page, their subagents with them, are the computer's to do: an undo from here on is too
  // late. Those of a later page can still be undone. One transaction, so both statements see the same page.
  const page = "from cloud_session_edits where user_id = ? and machine_key = ? and session_id > ? and (deleted_at is null or deleted_with is null) order by session_id limit ?";
  const pageBinds = [userId, machineKey, after, CLOUD_PENDING_EDITS_MAX];
  const [, read] = await env.DB.batch<EditRow>([
    env.DB.prepare(`
      update cloud_session_edits set taken_at = ? where user_id = ? and machine_key = ? and deleted_at is not null and taken_at is null
        and coalesce(deleted_with, session_id) in (select session_id ${page})
    `).bind(now, userId, machineKey, ...pageBinds),
    env.DB.prepare(`select * ${page}`).bind(...pageBinds),
  ]);
  const rows = read?.results ?? [];
  const edits = await Promise.all(rows.map(async (row): Promise<CloudPendingSessionEdit> => {
    const base = { sessionId: row.session_id, updatedAt: row.updated_at };
    return row.deleted_at != null ? { ...base, deleted: true } : { ...base, ...await editValues(keys, row) };
  }));
  // By page, not "the rest once these are done": edits of sessions the computer no longer has are never done.
  const nextCursor = rows.length === CLOUD_PENDING_EDITS_MAX ? rows[rows.length - 1]!.session_id : null;
  return json({ edits, nextCursor } satisfies CloudPendingSessionEdits);
}

type AppliedEdit = { sessionId: string; updatedAt: number };
const appliedKey = (edit: AppliedEdit): string => `${edit.sessionId} ${edit.updatedAt}`;

/**
 * An older computer did these edits but not their Workstream Groups, which it
 * does not know: only the group of each stays, for the day it updates or the
 * session is used there again (`pendingValuesAtSave`). Answers which edits stay.
 */
async function keepGroupEdits(env: CloudEnv, userId: string, machineKey: string, done: AppliedEdit[], now: number): Promise<Set<string>> {
  const kept = new Set<string>();
  let asked = new Map(done.map((edit) => [appliedKey(edit), edit.sessionId] as const));
  while (asked.size) {
    const rows = ((await env.DB.prepare(`
      select user_id, session_id, title_sealed, updated_at from cloud_session_edits
      where user_id = ? and machine_key = ? and session_id in (select value from json_each(?)) and deleted_at is null and title_sealed is not null
    `).bind(userId, machineKey, JSON.stringify([...asked.values()])).all<Pick<EditRow, "user_id" | "session_id" | "title_sealed" | "updated_at">>()).results ?? [])
      .map((row) => ({ row, key: appliedKey({ sessionId: row.session_id, updatedAt: row.updated_at }) }))
      .filter(({ key }) => asked.has(key));
    if (!rows.length) break;
    const keys = await userKeys(env, userId, now);
    // Not readable now: the edits stay whole, and the computer is asked again.
    if (!keys) return new Set([...kept, ...rows.map(({ key }) => key)]);
    const writes: { id: string; key: string; write: D1PreparedStatement }[] = [];
    for (const { row, key } of rows) {
      const { workGroup } = await openEditText(keys, row);
      if (workGroup === undefined) continue;
      writes.push({ id: row.session_id, key, write: env.DB.prepare("update cloud_session_edits set title_sealed = ?, pinned = null, snoozed_until = null, settled_at = null where user_id = ? and machine_key = ? and session_id = ? and updated_at = ? and title_sealed is ?")
        .bind(await sealEditText(keys, userId, row.session_id, { workGroup }), userId, machineKey, row.session_id, row.updated_at, row.title_sealed) });
    }
    const written = writes.length ? await env.DB.batch(writes.map(({ write }) => write)) : [];
    // One changed since it was read, as by a save that ended its group, is read again.
    asked = new Map();
    writes.forEach(({ id, key }, index) => {
      if (written[index]?.meta?.changes) kept.add(key);
      else asked.set(key, id);
    });
  }
  return kept;
}

/**
 * Ends one edit its computer has done (or can't: `computerGone`). A change made since stays for the next read.
 * The computer deletes a chat's subagents with it only in the projects it has open. One that can be in another
 * keeps a delete of its own, which that project does when it next opens; until then no list shows it. Without a
 * saved copy it is gone already: the computer removes the copy of what it deletes.
 * With `computerGone` nobody else gives back what these chats borrowed, and their copies are how a next try
 * finds it: while that fails, the edit stays for the next tick.
 */
async function finishEdit(env: CloudEnv, userId: string, machineKey: string, sessionId: string, updatedAt: number, now: number, computerGone = false): Promise<void> {
  // Taken first: from here an undo finds nothing to take back, while the copies below go.
  const row = await env.DB.prepare("update cloud_session_edits set taken_at = ? where user_id = ? and machine_key = ? and session_id = ? and updated_at = ? returning *")
    .bind(now, userId, machineKey, sessionId, updatedAt).first<EditRow>();
  if (!row) return;
  if (row.deleted_at != null) {
    // The copies go first: once the edit is gone, nothing hides them.
    const subagents = (await env.DB.prepare(`
      select session_id, other_project = 1 and (
        exists (select 1 from cloud_chat_copies c where c.user_id = e.user_id and c.chat_id = e.session_id)
        or exists (select 1 from cloud_session_copies s where s.user_id = e.user_id and s.session_id = e.session_id)
      ) as keep
      from cloud_session_edits e where user_id = ? and machine_key = ? and deleted_with = ?
    `).bind(userId, machineKey, sessionId).all<{ session_id: string; keep: number | null }>()).results ?? [];
    // Saved before a copy goes: a second try, after a write that failed below, finds no copy to tell by.
    const kept = computerGone ? [] : subagents.filter((entry) => entry.keep === 1).map((entry) => entry.session_id);
    // Another computer that has this delete to do too (`movePendingEditsStatements`) could not tell any more: each of its own that can be in another project keeps one.
    await env.DB.prepare(`
      update cloud_session_edits set deleted_with = null where user_id = ?1 and deleted_with = ?3
        and case when machine_key = ?2 then session_id in (select value from json_each(?4)) else other_project = 1 end
    `).bind(userId, machineKey, sessionId, JSON.stringify(kept)).run();
    const ended = [...subagents.map((entry) => entry.session_id), sessionId];
    if (computerGone && !await releaseBorrowed(env, userId, ended, { instanceId: null, machineKey }, { now })) return;
    for (const id of ended) {
      for (const key of await copyKeys(env, userId, id)) await deleteCopies(env, userId, key, id);
    }
  }
  await env.DB.batch([
    // The mark goes with this row. A delete that waits for another computer too (`movePendingEditsStatements`) keeps it: the chat is gone here, so an undo is too late.
    ...(row.deleted_at != null ? [env.DB.prepare("update cloud_session_edits set taken_at = coalesce(taken_at, ?) where user_id = ? and session_id = ? and machine_key <> ? and deleted_at is not null").bind(now, userId, sessionId, machineKey)] : []),
    env.DB.prepare("delete from cloud_session_edits where user_id = ? and machine_key = ? and deleted_with = ? and deleted_at is not null").bind(userId, machineKey, row.deleted_at != null ? sessionId : ""),
    env.DB.prepare("delete from cloud_session_edits where user_id = ? and machine_key = ? and session_id = ? and updated_at = ?").bind(userId, machineKey, sessionId, updatedAt),
  ]);
}

/** `POST /cloud/chats/:machine/edits/applied`, from the computer. */
async function handleApplied(request: Request, env: CloudEnv, userId: string, machineKey: string, now: number): Promise<Response> {
  const body = await readJson(request);
  const applied: unknown[] = Array.isArray(body?.applied) ? body.applied.slice(0, CLOUD_PENDING_EDITS_MAX) : [];
  const done = applied.flatMap((entry) => {
    const { sessionId, updatedAt, workGroup } = (entry ?? {}) as { sessionId?: unknown; updatedAt?: unknown; workGroup?: unknown };
    return typeof sessionId === "string" && ROW_ID.test(sessionId) && typeof updatedAt === "number" ? [{ sessionId, updatedAt, group: workGroup === true }] : [];
  });
  const kept = await keepGroupEdits(env, userId, machineKey, done.filter((edit) => !edit.group), now);
  for (const edit of done) {
    if (!kept.has(appliedKey(edit))) await finishEdit(env, userId, machineKey, edit.sessionId, edit.updatedAt, now);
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
  provider?: CloudProvider | null,
): Promise<Response | null> {
  const [machineKey, name, step, ...rest] = segmentsAfter(path, CLOUD_PATHS.chats);
  if (name !== "edits" || rest.length || !machineKey || !ROW_ID.test(machineKey)) return null;
  if (step !== undefined && step !== "applied") return null;
  if (request.method === "POST" && !step) {
    return handleEdit(request, env, userId, machineKey, now, (computer) => {
      const told = nudge(computer).catch((error: unknown) => {
        // Not lost: the computer reads its edits at its next wake or start.
        logCloud("cloud.session_edit_nudge_failed", { userId, instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
      });
      waitUntil?.(told);
    }, { provider, now, waitUntil });
  }
  if (request.method !== (step ? "POST" : "GET")) return null;
  // Reading its edits and answering for them is the computer's alone.
  const computer = await callingComputer(env, request, userId, null);
  if (computer?.machine_key?.toLowerCase() !== machineKey.toLowerCase()) return fail("not_found", "DAEX Cloud has no such computer.", 404);
  if (step) return handleApplied(request, env, userId, machineKey, now);
  const keys = await userKeys(env, userId, now);
  return keys ? handlePending(env, keys, userId, machineKey, new URL(request.url).searchParams.get("after") ?? "", now) : fail("unavailable", "Saved chats aren't available right now. Try again soon.", 503);
}

/** The minute tick: finishes the edits whose computer was deleted before it could do them, so a deleted chat's copy goes too. */
export async function finishOrphanedSessionEdits(env: CloudEnv, now: number): Promise<number> {
  const rows = (await env.DB.prepare(`
    select user_id, machine_key, session_id, updated_at from cloud_session_edits e
    where updated_at < ? and deleted_with is null and not exists (
      select 1 from cloud_computers c where c.user_id = e.user_id and lower(c.machine_key) = lower(e.machine_key) and (c.deleted_at is null or c.deleted_at >= ?)
    ) order by updated_at limit ?
  `).bind(now - ORPHAN_AFTER_MS, now - ORPHAN_AFTER_MS, ORPHANS_PER_TICK).all<Pick<EditRow, "user_id" | "machine_key" | "session_id" | "updated_at">>()).results ?? [];
  for (const row of rows) {
    await finishEdit(env, row.user_id, row.machine_key, row.session_id, row.updated_at, now, true).catch((error: unknown) => {
      reportCloudFailure("cloud.session_edit_cleanup_failed", { userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
    });
  }
  return rows.length;
}

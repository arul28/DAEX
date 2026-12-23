/**
 * Changes to sessions of a DAEX Cloud computer that is not awake (delete,
 * rename, pin, snooze, settle). They go to the account, which shows them on
 * every device and keeps them for the computer's next wake; this window's rows
 * show them at once. `cloudSavedChatsSync.ts` reads the list they change.
 */

import type { OpenProjectBinding } from "../../shared/types/core";
import type { TerminalSessionSummary } from "../../shared/types";
import { savedChatsMachineKey, type CloudSessionEdit } from "../../shared/cloudSavedChats";
import { isChatToolType } from "../../shared/sessionSpawnNesting";
import { isAdeAvailable } from "../lib/adeAvailability";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { rootAppStoreApi } from "./appStore";
import { cloudConnectionMachineKey, savedChatLocation } from "./cloudSavedChats";
import { machineOnline, noteCloudSavedChatsDeleted } from "./cloudSavedChatsSync";
import { savedTerminalAddress } from "./cloudSavedTerminals";

/** `/settle` and `/edits` under `/cloud/chats/:m` take at most 200 ids; a group of rows can be larger. */
const SAVED_SESSIONS_BATCH = 200;

/**
 * Sessions deleted here while their computer rested, until its own list comes
 * without them: right after a wake that list can still have one, for the
 * moment before the computer does the delete. `seenAt` is when it first did;
 * past `DELETE_WAIT_MS` the delete went wrong there and the row shows again.
 */
const deletesWaiting = new Map<string, { machineKey: string; seenAt: number | null }>();
const DELETE_WAIT_MS = 60_000;

registerAccountOwnedCache("cloud: saved session deletes", () => deletesWaiting.clear());

/** A woken computer's own session list, without what was deleted here while it slept. */
export function withoutDeletesWaiting(targetId: string, sessions: TerminalSessionSummary[], fullList: boolean): TerminalSessionSummary[] {
  if (deletesWaiting.size === 0) return sessions;
  const machineKey = cloudConnectionMachineKey(targetId)?.toLowerCase();
  if (!machineKey) return sessions;
  const listed = new Set(sessions.map((session) => session.id));
  const hidden = new Set<string>();
  for (const [sessionId, waiting] of deletesWaiting) {
    if (waiting.machineKey !== machineKey) continue;
    if (!listed.has(sessionId)) {
      if (fullList) deletesWaiting.delete(sessionId);
      continue;
    }
    waiting.seenAt ??= Date.now();
    if (Date.now() - waiting.seenAt < DELETE_WAIT_MS) hidden.add(sessionId);
    else deletesWaiting.delete(sessionId);
  }
  return hidden.size > 0 ? withoutDeleted(sessions, hidden) : sessions;
}

/**
 * Some of a bulk change's batches reached the account and a later one failed.
 * The changed ids stay changed (and keep their Undo); the caller reports the
 * ids the server did not change.
 */
export class PartialSavedChatsSettleError extends Error {
  readonly changed: readonly string[];
  readonly failed: readonly string[];

  constructor(changed: readonly string[], failed: readonly string[], cause?: unknown) {
    super("Some saved chats couldn't be changed.");
    this.name = "PartialSavedChatsSettleError";
    this.changed = changed;
    this.failed = failed;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** The slices that show a cloud computer's rows, by its account key. */
function slicesOfCloudMachine(machineKey: string) {
  const wanted = machineKey.toLowerCase();
  return Object.entries(rootAppStoreApi.getState().crossMachineLanesByMachineId)
    .filter(([sliceId]) => (savedChatsMachineKey(sliceId) ?? cloudConnectionMachineKey(sliceId))?.toLowerCase() === wanted)
    .map(([, entry]) => entry);
}

/** Shows a change in this window's rows of a cloud computer now, without waiting for the next read. */
function patchSavedRows(machineKey: string, patch: (sessions: TerminalSessionSummary[]) => TerminalSessionSummary[]): void {
  for (const entry of slicesOfCloudMachine(machineKey)) {
    const sessions = patch(entry.sessions);
    if (sessions !== entry.sessions) rootAppStoreApi.getState().mergeCrossMachineLanes({ ...entry, sessions });
  }
}

/** Work rows by the saved copy each names (`savedAddress`), then sent in batches the server takes. */
async function sendForSavedRows(
  addresses: ReadonlyArray<{ rowId: string; machineKey: string; sessionId: string }>,
  send: (machineKey: string, sessionIds: string[]) => Promise<readonly string[]>,
): Promise<{ changed: Set<string>; failed: string[]; error: unknown }> {
  const groups = new Map<string, { machineKey: string; rows: Array<{ rowId: string; sessionId: string }> }>();
  for (const { rowId, machineKey, sessionId } of addresses) {
    const groupKey = machineKey.toLowerCase();
    const group = groups.get(groupKey) ?? { machineKey, rows: [] };
    group.rows.push({ rowId, sessionId });
    groups.set(groupKey, group);
  }
  const changed = new Set<string>();
  const failed: string[] = [];
  let error: unknown = null;
  for (const group of groups.values()) {
    for (let start = 0; start < group.rows.length; start += SAVED_SESSIONS_BATCH) {
      const batch = group.rows.slice(start, start + SAVED_SESSIONS_BATCH);
      try {
        const answered = new Set(await send(group.machineKey, batch.map((row) => row.sessionId)));
        for (const row of batch) if (answered.has(row.sessionId)) changed.add(row.rowId);
      } catch (failure) {
        // A later batch failing leaves the earlier ones changed on the
        // server: keep those rows changed (and in Undo), and report the rest.
        failed.push(...batch.map((row) => row.rowId));
        error ??= failure;
      }
    }
  }
  return { changed, failed: failed.filter((id) => !changed.has(id)), error };
}

/**
 * Deletes, renames, pins, snoozes or settles sessions of a cloud computer that
 * is not awake, by their Work rows. The account shows it everywhere at once
 * and the computer does the same at its next wake; nothing wakes here. With
 * the computer deleted, the saved copies themselves are changed or deleted.
 * Answers the rows that changed: an undo (`deleted: false`) leaves out a
 * delete the computer has already done.
 */
export async function editSavedCloudSessions(
  machineKey: string,
  rowIds: readonly string[],
  edit: CloudSessionEdit,
  pin?: OpenProjectBinding | null,
): Promise<string[]> {
  const api = window.ade?.cloud?.savedChats?.edit;
  if (!isAdeAvailable(api)) throw new Error("Changing a chat while its computer is asleep isn't available right now.");
  const addresses = [...new Set(rowIds.filter(Boolean))].flatMap((rowId) => {
    const terminal = savedTerminalAddress(rowId);
    if (terminal) return [{ rowId, ...terminal }];
    const own = { rowId, machineKey, sessionId: rowId };
    // A chat whose lane moved to a new computer is still listed from the old
    // one's copy: that copy shows the change too. A delete hides every copy.
    const readKey = edit.deleted === undefined && pin ? savedChatLocation(pin, rowId, machineOnline)?.readMachineKey?.trim() : null;
    return readKey && readKey.toLowerCase() !== machineKey.toLowerCase() ? [own, { ...own, machineKey: readKey }] : [own];
  });
  if (addresses.length === 0) return [];
  const { changed, failed, error } = await sendForSavedRows(addresses, async (key, sessionIds) => (
    (await api({ machineKey: key, sessionIds, edit })).sessionIds
  ));
  if (changed.size > 0) {
    for (const row of addresses) {
      if (edit.deleted === undefined || !changed.has(row.rowId)) continue;
      if (edit.deleted) deletesWaiting.set(row.sessionId, { machineKey: row.machineKey.toLowerCase(), seenAt: null });
      else deletesWaiting.delete(row.sessionId);
    }
    if (edit.deleted) {
      noteCloudSavedChatsDeleted({ chatIds: addresses.filter((row) => changed.has(row.rowId)).map((row) => row.sessionId) });
      patchSavedRows(machineKey, (sessions) => withoutDeleted(sessions, changed));
    } else if (edit.deleted === undefined) {
      const settledAt = edit.settled === undefined ? undefined : edit.settled ? new Date().toISOString() : null;
      patchSavedRows(machineKey, (sessions) => patchRows(sessions, changed, (session) => ({
        ...session,
        ...(edit.title !== undefined ? { title: edit.title } : {}),
        ...(edit.pinned !== undefined ? { pinned: edit.pinned } : {}),
        ...(edit.snoozedUntil !== undefined ? { snoozedUntil: edit.snoozedUntil } : {}),
        ...(settledAt !== undefined ? settledRow(session, settledAt) : {}),
      })));
    }
  }
  return changedOrThrow([...changed], failed, error);
}

/** Nothing changed: the server's own sentence says why. Some did: the caller keeps those. */
function changedOrThrow(changed: string[], failed: readonly string[], error: unknown): string[] {
  if (failed.length === 0) return changed;
  throw changed.length === 0 ? error : new PartialSavedChatsSettleError(changed, failed, error);
}

function patchRows(
  sessions: TerminalSessionSummary[],
  ids: ReadonlySet<string>,
  patch: (session: TerminalSessionSummary) => TerminalSessionSummary,
): TerminalSessionSummary[] {
  return sessions.some((session) => ids.has(session.id))
    ? sessions.map((session) => (ids.has(session.id) ? patch(session) : session))
    : sessions;
}

const settledRow = (session: TerminalSessionSummary, settledAt: string | null) => ({
  settledAt,
  ...(settledAt ? {} : { settleOverride: session.settleOverride === "settled" ? null : session.settleOverride }),
});

/** The rows left once these are deleted: a chat's subagents go with it, as on its computer. */
function withoutDeleted(sessions: TerminalSessionSummary[], deleted: ReadonlySet<string>): TerminalSessionSummary[] {
  const gone = new Set(deleted);
  for (let size = 0; size !== gone.size;) {
    size = gone.size;
    for (const session of sessions) {
      const parent = session.orchestrationParentSessionId;
      if (parent && gone.has(parent) && session.spawnKind === "subagent") gone.add(session.id);
    }
  }
  const kept = sessions.filter((session) => !gone.has(session.id));
  return kept.length === sessions.length ? sessions : kept;
}

/**
 * Settles or unsettles saved DAEX Cloud chats, CLIs and shells on the account
 * server without waking a computer (ADE-325), then patches the local saved
 * slices immediately so the row moves to/from the Settled shelf without
 * waiting for the next poll.
 */
export async function settleSavedCloudChats(
  machineKey: string,
  rowIds: readonly string[],
  settled: boolean,
  pin?: OpenProjectBinding | null,
): Promise<string[]> {
  const ids = [...new Set(rowIds.filter(Boolean))];
  // A CLI's or shell's settle is an edit: `/settle` takes chats only.
  const toolTypes = new Map(slicesOfCloudMachine(machineKey).flatMap((entry) => entry.sessions.map((session) => [session.id, session.toolType] as const)));
  const terminals = ids.filter((id) => savedTerminalAddress(id) != null || (toolTypes.has(id) && !isChatToolType(toolTypes.get(id))));
  const chats = ids.filter((id) => !terminals.includes(id));
  if (terminals.length === 0) return settleSavedChatRows(machineKey, chats, settled, pin);
  const parts = [
    { asked: terminals, run: () => editSavedCloudSessions(machineKey, terminals, { settled }, pin) },
    { asked: chats, run: () => settleSavedChatRows(machineKey, chats, settled, pin) },
  ];
  const changed: string[] = [];
  const failed: string[] = [];
  let firstError: unknown = null;
  for (const { asked, run } of parts) {
    try {
      changed.push(...await run());
    } catch (error) {
      const partial = error instanceof PartialSavedChatsSettleError ? error : null;
      changed.push(...partial?.changed ?? []);
      failed.push(...partial?.failed ?? asked);
      firstError ??= error;
    }
  }
  return changedOrThrow(changed, failed, firstError);
}

async function settleSavedChatRows(
  machineKey: string,
  chatIds: readonly string[],
  settled: boolean,
  pin?: OpenProjectBinding | null,
): Promise<string[]> {
  const api = window.ade?.cloud?.savedChats?.settle;
  if (!api) throw new Error("Settling saved chats isn't available right now.");
  if (chatIds.length === 0) return [];
  let settledAt: string | null = null;
  // A chat whose lane moved to a new computer is listed under that computer
  // but read from the old one's copy until the new one saves its own: settle
  // the copy that exists.
  const addresses = chatIds.map((id) => ({
    rowId: id,
    sessionId: id,
    machineKey: (pin ? savedChatLocation(pin, id, machineOnline)?.readMachineKey : null)?.trim() || machineKey,
  }));
  const { changed, failed, error } = await sendForSavedRows(addresses, async (key, ids) => {
    const result = await api({ machineKey: key, chatIds: ids, settled });
    settledAt = result.settledAt;
    return result.chatIds;
  });
  if (changed.size > 0) patchSavedRows(machineKey, (sessions) => patchRows(sessions, changed, (session) => ({ ...session, ...settledRow(session, settledAt) })));
  return changedOrThrow([...changed], failed, error);
}

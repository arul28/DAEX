/**
 * Changes to sessions of a DAEX Cloud computer that is not awake (delete,
 * rename, pin, snooze, group, settle). They go to the account, which shows them on
 * every device and keeps them for the computer's next wake; this window's rows
 * show them at once. `cloudSavedChatsSync.ts` reads the list they change.
 */

import type { OpenProjectBinding } from "../../shared/types/core";
import type { TerminalSessionSummary } from "../../shared/types";
import { savedChatsMachineKey, type CloudSessionEdit } from "../../shared/cloudSavedChats";
import { isChatToolType } from "../../shared/sessionSpawnNesting";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { isAdeAvailable } from "../lib/adeAvailability";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { rootAppStoreApi } from "./appStore";
import { cloudConnectionMachineKey, savedChatLocation } from "./cloudSavedChats";
import { cloudMachineKeyAtRest, forgetCloudSavedChatsDeleted, goneCloudMachineKey, machineOnline, noteCloudSavedChatsDeleted, patchCloudSavedChatRows, savedChatsDeleteTick } from "./cloudSavedChatsSync";
import { savedTerminalAddress } from "./cloudSavedTerminals";

/** `/settle` and `/edits` under `/cloud/chats/:m` take at most 200 ids; a group of rows can be larger. */
const SAVED_SESSIONS_BATCH = 200;

/**
 * Sessions deleted here while their computer rested: right after a wake its
 * own lists can still have one, for the moment before the computer does the
 * delete. `answeredAt` is its first list since; past `DELETE_WAIT_MS` a row
 * still there is a delete that went wrong, and it shows again. A list without
 * the row ends nothing: the row can be on an older page.
 */
const deletesWaiting = new Map<string, { machineKey: string; answeredAt: number | null; deletedWith: string | null }>();
const DELETE_WAIT_MS = 60_000;

registerAccountOwnedCache("cloud: saved session deletes", () => deletesWaiting.clear());

/** The ids that went with the delete of this row: its own, its session's when that differs, and its subagents'. */
export function savedDeleteFamily(rowId: string): string[] {
  const root = savedTerminalAddress(rowId)?.sessionId ?? rowId;
  return [...new Set([rowId, root, ...[...deletesWaiting].flatMap(([id, waiting]) => (waiting.deletedWith === root ? [id] : []))])];
}

/** Rows of a woken computer's own session list, or of an older page of it, without what was deleted here while it slept. */
export function withoutDeletesWaiting(targetId: string, sessions: TerminalSessionSummary[]): TerminalSessionSummary[] {
  if (deletesWaiting.size === 0) return sessions;
  const machineKey = cloudConnectionMachineKey(targetId)?.toLowerCase();
  if (!machineKey) return sessions;
  const hidden = new Set<string>();
  for (const [sessionId, waiting] of deletesWaiting) {
    if (waiting.machineKey !== machineKey) continue;
    waiting.answeredAt ??= Date.now();
    if (Date.now() - waiting.answeredAt < DELETE_WAIT_MS) hidden.add(sessionId);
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
type CloudSliceEntry = {
  machineKey: string;
  gone: boolean;
  entry: ReturnType<typeof rootAppStoreApi.getState>["crossMachineLanesByMachineId"][string];
};

function allCloudSlices(): CloudSliceEntry[] {
  const out: CloudSliceEntry[] = [];
  for (const [sliceId, entry] of Object.entries(rootAppStoreApi.getState().crossMachineLanesByMachineId)) {
    const goneKey = goneCloudMachineKey(sliceId);
    const key = savedChatsMachineKey(sliceId) ?? cloudConnectionMachineKey(sliceId) ?? goneKey;
    if (!key) continue;
    out.push({ machineKey: key.toLowerCase(), gone: goneKey != null || entry.computerGone === true, entry });
  }
  return out;
}

function slicesOfCloudMachine(machineKey: string) {
  const wanted = machineKey.toLowerCase();
  return allCloudSlices().filter((slice) => slice.machineKey === wanted).map((slice) => slice.entry);
}

/** Shows a change in this window's rows of a cloud computer now, without waiting for the next read. */
function patchSavedRows(machineKey: string, patch: (sessions: TerminalSessionSummary[]) => TerminalSessionSummary[]): void {
  for (const entry of slicesOfCloudMachine(machineKey)) {
    const sessions = patch(entry.sessions);
    if (sessions !== entry.sessions) rootAppStoreApi.getState().mergeCrossMachineLanes({ ...entry, sessions });
  }
}

/** One saved copy of a Work row. A row can have two; `extra` is the one whose failure alone fails nothing. */
type SavedAddress = { rowId: string; machineKey: string; sessionId: string; extra?: boolean };

/** Sent in batches the server takes. Answers the rows that changed and the rows that did not reach it. */
async function sendForSavedRows(
  addresses: readonly SavedAddress[],
  send: (machineKey: string, sessionIds: string[]) => Promise<readonly string[]>,
): Promise<{ changed: Set<string>; failed: string[]; error: unknown }> {
  const groups = new Map<string, { machineKey: string; rows: SavedAddress[] }>();
  for (const address of addresses) {
    const groupKey = address.machineKey.toLowerCase();
    const group = groups.get(groupKey) ?? { machineKey: address.machineKey, rows: [] };
    group.rows.push(address);
    groups.set(groupKey, group);
  }
  const changed = new Set<string>();
  const failed = new Set<string>();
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
        for (const row of batch) if (!row.extra) failed.add(row.rowId);
        error ??= failure;
      }
    }
  }
  for (const rowId of failed) changed.delete(rowId);
  return { changed, failed: [...failed], error };
}

/**
 * Deletes, renames, pins, snoozes, groups or settles sessions of a cloud computer that
 * is not awake, by their Work rows. The account shows it everywhere at once
 * and the computer does the same at its next wake; nothing wakes here. With
 * the computer deleted, the saved copies themselves are changed or deleted.
 * Answers the rows that changed: an undo (`deleted: false`) leaves out a
 * delete the computer has already taken.
 */
export async function editSavedCloudSessions(
  machineKey: string,
  rowIds: readonly string[],
  edit: CloudSessionEdit,
  pin?: OpenProjectBinding | null,
): Promise<string[]> {
  const api = window.ade?.cloud?.savedChats?.edit;
  if (!isAdeAvailable(api)) throw new Error("Changing a chat while its computer is asleep isn't available right now.");
  const addresses = [...new Set(rowIds.filter(Boolean))].flatMap((rowId): SavedAddress[] => {
    const terminal = savedTerminalAddress(rowId);
    if (terminal) return [{ rowId, ...terminal }];
    const own = { rowId, machineKey, sessionId: rowId };
    // A chat whose lane moved to a new computer is still listed from the old
    // one's copy: that copy shows the change too. A delete hides every copy.
    const readKey = edit.deleted === undefined && pin ? savedChatLocation(pin, rowId, machineOnline)?.readMachineKey?.trim() : null;
    return readKey && readKey.toLowerCase() !== machineKey.toLowerCase() ? [own, { ...own, machineKey: readKey, extra: true }] : [own];
  });
  if (addresses.length === 0) return [];
  const askedAt = savedChatsDeleteTick();
  const { changed, failed, error } = await sendForSavedRows(addresses, async (key, sessionIds) => (
    (await api({ machineKey: key, sessionIds, edit })).sessionIds
  ));
  if (changed.size > 0) {
    const roots = addresses.filter((address) => changed.has(address.rowId));
    if (edit.deleted) {
      hideDeleted(machineKey, roots);
    } else if (edit.deleted === false) {
      const back = new Set(roots.map((root) => root.sessionId));
      for (const [sessionId, waiting] of deletesWaiting) {
        if (waiting.deletedWith && back.has(waiting.deletedWith)) back.add(sessionId);
      }
      for (const sessionId of back) deletesWaiting.delete(sessionId);
      forgetCloudSavedChatsDeleted(back, askedAt);
    } else {
      const settledAt = edit.settled === undefined ? undefined : edit.settled ? new Date().toISOString() : null;
      const patch = {
        ...(edit.title !== undefined ? { title: edit.title } : {}),
        ...(edit.pinned !== undefined ? { pinned: edit.pinned } : {}),
        ...(edit.snoozedUntil !== undefined ? { snoozedUntil: edit.snoozedUntil } : {}),
        ...(edit.workGroup !== undefined ? { workGroup: edit.workGroup } : {}),
      };
      patchSavedRows(machineKey, (sessions) => patchRows(sessions, changed, (session) => ({
        ...session,
        ...patch,
        ...(settledAt !== undefined ? settledRow(session, settledAt) : {}),
      })));
      patchCloudSavedChatRows(new Set(roots.map((root) => root.sessionId)), { ...patch, ...(settledAt !== undefined ? { settledAt } : {}) });
    }
  }
  return changedOrThrow([...changed], failed, error);
}

/**
 * Puts Work rows of a cloud computer at rest in a Workstream Group, or takes
 * them out (null). The rows are named, not looked up by their group: the
 * caller already shows the change. Answers whether any changed, or null when
 * the computer behind `pin` takes the change itself.
 */
export async function editRestingWorkGroup(
  pin: OpenProjectBinding | null | undefined,
  rowIds: readonly string[],
  workGroup: SessionWorkGroup | null,
): Promise<boolean | null> {
  const machineKey = cloudMachineKeyAtRest(pin);
  if (!machineKey) return null;
  return rowIds.length > 0 && (await editSavedCloudSessions(machineKey, rowIds, { workGroup }, pin)).length > 0;
}

/** Takes deleted rows out of this window with the subagents that go with each, and keeps a late list from bringing any back. */
function hideDeleted(machineKey: string, roots: readonly SavedAddress[]): void {
  const slices = allCloudSlices();
  const originKey = machineKey.toLowerCase();
  // Traverse descendants across every cloud slice (matching account-directory
  // `withSubagents`), then hide only rows on the deleting computer or a gone
  // computer so protected descendants on other existing computers stay visible
  // while grandchildren back on the deleting/gone computer are still removed.
  const allSessions = slices.flatMap((slice) => slice.entry.sessions);
  const gone = new Set<string>();
  const hiddenRowIdsBySlice = new Map<CloudSliceEntry["entry"], Set<string>>();
  for (const root of roots) {
    const rootKey = root.machineKey.toLowerCase();
    gone.add(root.sessionId);
    deletesWaiting.set(root.sessionId, { machineKey: rootKey, answeredAt: null, deletedWith: null });
    const allFamily = withSubagents(allSessions, new Set([root.rowId]));
    for (const slice of slices) {
      if (!slice.gone && slice.machineKey !== originKey && slice.machineKey !== rootKey) continue;
      let removedForSlice = hiddenRowIdsBySlice.get(slice.entry);
      for (const session of slice.entry.sessions) {
        if (!allFamily.has(session.id)) continue;
        const sessionId = savedTerminalAddress(session.id)?.sessionId ?? session.id;
        gone.add(sessionId);
        deletesWaiting.set(sessionId, {
          machineKey: slice.machineKey,
          answeredAt: null,
          deletedWith: session.id === root.rowId ? null : root.sessionId,
        });
        if (!removedForSlice) {
          removedForSlice = new Set<string>();
          hiddenRowIdsBySlice.set(slice.entry, removedForSlice);
        }
        removedForSlice.add(session.id);
      }
    }
  }
  noteCloudSavedChatsDeleted({ chatIds: gone });
  for (const [entry, rowIds] of hiddenRowIdsBySlice) {
    const kept = entry.sessions.filter((session) => !rowIds.has(session.id));
    if (kept.length !== entry.sessions.length) {
      rootAppStoreApi.getState().mergeCrossMachineLanes({ ...entry, sessions: kept });
    }
  }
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

/** These rows and the subagents a delete takes with them, as on their computer. */
function withSubagents(sessions: readonly TerminalSessionSummary[], ids: ReadonlySet<string>): Set<string> {
  const family = new Set(ids);
  for (let size = 0; size !== family.size;) {
    size = family.size;
    for (const session of sessions) {
      const parent = session.orchestrationParentSessionId;
      if (parent && family.has(parent) && session.spawnKind === "subagent") family.add(session.id);
    }
  }
  return family;
}

/** The rows left once these are deleted. */
function withoutDeleted(sessions: TerminalSessionSummary[], deleted: ReadonlySet<string>): TerminalSessionSummary[] {
  const gone = withSubagents(sessions, deleted);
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
  // `/settle` sets a chat's settled time and nothing else. A CLI or shell has
  // no such column, and unsettling a chat with no settled time clears what its
  // computer keeps (`settleOverride`): both are edits.
  const rows = new Map(slicesOfCloudMachine(machineKey).flatMap((entry) => entry.sessions.map((session) => [session.id, session] as const)));
  const asEdits = ids.filter((id) => {
    const row = rows.get(id);
    return savedTerminalAddress(id) != null || (row != null && (!isChatToolType(row.toolType) || (!settled && !row.settledAt)));
  });
  const chats = ids.filter((id) => !asEdits.includes(id));
  if (asEdits.length === 0) return settleSavedChatRows(machineKey, chats, settled, pin);
  const parts = [
    { asked: asEdits, run: () => editSavedCloudSessions(machineKey, asEdits, { settled }, pin) },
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
  if (changed.size > 0) {
    patchSavedRows(machineKey, (sessions) => patchRows(sessions, changed, (session) => ({ ...session, ...settledRow(session, settledAt) })));
    patchCloudSavedChatRows(changed, { settledAt });
  }
  return changedOrThrow([...changed], failed, error);
}

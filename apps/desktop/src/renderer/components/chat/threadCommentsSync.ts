import type { OpenProjectBinding } from "../../../shared/types";
import {
  LOCAL_THREAD_COMMENT_ID_PREFIX,
  THREAD_COMMENT_MISSING_MESSAGE,
  cleanThreadCommentBody,
  isLocalThreadComment,
  newThreadCommentClientId,
  threadCommentQuoteText,
  threadCommentMovedOn,
  type ChatThreadComment,
} from "../../../shared/threadComments";
import { shouldHoldThreadCommentOnDevice } from "../../state/cloudSavedChatsSync";
import { withChatPin } from "./chatMachinePin";
import {
  clearCachedBundledThreadComments,
  consumePendingOpenBundleThreadComments,
} from "./remoteChatOpenBundle";
import { isThreadCommentGone, isTransientThreadCommentError, threadCommentError, threadCommentRawError } from "./threadCommentErrors";
import {
  deleteHeldThreadComment,
  dropHeldChange,
  heldChat,
  holdChangeAgainst,
  holdDeleteAgainst,
  holdNewAgainst,
  holdUnsavedOnDevice,
  isDeviceHeldThreadComment,
  mergeCommentChange,
  sameHeldChange,
  threadCommentChangeHeldOnDevice,
  updateHeldThreadComment,
  type HeldChange,
} from "./threadCommentsHeldOnDevice";
import {
  outboxChange,
  outboxChat,
  outboxComment,
  patchOutboxComment,
  saveOutbox,
  type OutboxComment,
} from "./threadCommentsOutbox";
import {
  changeHostThreadComments,
  clearHostThreadCommentsForTests,
  currentThreadCommentId,
  hostCommentIsSettled,
  hostThreadComments,
  hydratedHostThreadComments,
  publishThreadComments,
  readHostThreadComments,
  rememberSettledComment,
  settleHostListsWith,
} from "./threadCommentsState";

/*
 * Sends the outbox (`threadCommentsOutbox.ts`) to the chat's host. Every
 * change shows at once and is saved here first; a flaky link tries again with
 * a growing delay, and at once on a reconnect, `online`, a tab coming back or
 * Send. A refusal stays on the comment for the person to see.
 *
 * Nothing here wakes a resting DAEX Cloud computer: what it had not saved
 * moves to `threadCommentsHeldOnDevice.ts`, and the next send carries it.
 */

/** The API, when this client has it (an older preload or a mock may not). */
export function threadCommentsApi() {
  return typeof window === "undefined" ? undefined : window.ade?.agentChat?.threadComments;
}
export type ThreadCommentsApi = NonNullable<ReturnType<typeof threadCommentsApi>>;

/** Where a chat's comment writes go: its machine, and whether that machine rests. */
export type ThreadCommentReach = {
  pin: OpenProjectBinding | null | undefined;
  machineRests: boolean;
};

const RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000, 20_000, 40_000, 60_000] as const;

/** What runs now for one chat. Nothing here outlives the page. */
type ChatRun = {
  reach: ThreadCommentReach | null;
  /** Panes that show the chat. A chat nobody shows stops trying after the last delay. */
  openPanes: number;
  /** Ids (local, host, and the delete sweep's) with a call out. */
  busy: Set<string>;
  work: Set<Promise<void>>;
  timer: ReturnType<typeof setTimeout> | null;
  tries: number;
  /** Ids whose last try hit the link; they go again by themselves. */
  waiting: Set<string>;
  /** Why the host refused the last change to a comment, by its id. */
  refused: Map<string, string>;
  /** The host sends client ids back, so nothing is matched by its words. */
  keepsClientIds: boolean;
};
const runs = new Map<string, ChatRun>();
const DELETE_SWEEP = "\0deletes";

function runOf(sessionId: string): ChatRun {
  let run = runs.get(sessionId);
  if (!run) {
    run = {
      reach: null, openPanes: 0, busy: new Set(), work: new Set(), timer: null, tries: 0,
      waiting: new Set(), refused: new Map(), keepsClientIds: false,
    };
    runs.set(sessionId, run);
  }
  return run;
}

function holdsOnDevice(reach: ThreadCommentReach): boolean {
  return shouldHoldThreadCommentOnDevice(reach.machineRests, reach.pin);
}

// ── What the UI shows about a comment's save ──

export type ThreadCommentSaveState =
  | { kind: "syncing" }
  /** The comment is only here: Retry and Discard (`discard`: a Discard that didn't reach the host). */
  | { kind: "failed"; error: string; discard: boolean }
  /** The host has the comment and refused the last change to it. */
  | { kind: "refused"; error: string };

export function threadCommentSaveState(sessionId: string, commentId: string): ThreadCommentSaveState | null {
  const failure = outboxComment(sessionId, commentId)?.failure;
  if (failure) return { kind: "failed", ...failure };
  const run = runs.get(sessionId);
  if (run?.waiting.has(commentId) || (run?.tries && run.busy.has(commentId))) return { kind: "syncing" };
  const refused = run?.refused.get(commentId);
  return refused ? { kind: "refused", error: refused } : null;
}

export function threadCommentFailed(sessionId: string, commentId: string): boolean {
  return outboxComment(sessionId, commentId)?.failure != null;
}

// ── Running calls, one per comment ──

/**
 * Runs `task` for `id` unless one is out already. When it ends, what is still
 * unsaved goes again after a delay. `task` answers whether the link failed it.
 */
function runTask(sessionId: string, id: string, task: () => Promise<{ linkFailed: boolean }>): void {
  const run = runOf(sessionId);
  if (run.busy.has(id)) return;
  run.busy.add(id);
  const work = task()
    .catch((error: unknown) => {
      console.warn("[thread-comments] sync-task-failed", { sessionId, error: threadCommentRawError(error) });
      // Not known to be done, so it waits like a link failure instead of going round at once.
      return { linkFailed: true };
    })
    .then(({ linkFailed }) => {
      run.busy.delete(id);
      run.work.delete(work);
      if (linkFailed) run.waiting.add(id);
      else {
        run.waiting.delete(id);
        run.tries = 0;
      }
      publishThreadComments([sessionId]);
      if (linkFailed) scheduleRetry(sessionId);
      // What was made while this call was out, or waited for it.
      else sendUnsaved(sessionId);
    });
  run.work.add(work);
}

function scheduleRetry(sessionId: string): void {
  const run = runOf(sessionId);
  if (run.timer || !run.reach) return;
  if (run.tries >= RETRY_DELAYS_MS.length && run.openPanes === 0) return;
  const delay = RETRY_DELAYS_MS[Math.min(run.tries, RETRY_DELAYS_MS.length - 1)]!;
  run.tries += 1;
  run.timer = setTimeout(() => {
    run.timer = null;
    run.waiting.clear();
    sendUnsaved(sessionId);
  }, delay);
}

/** Sends everything unsaved that has no call out and is not waiting for a retry. */
function sendUnsaved(sessionId: string): void {
  const run = runOf(sessionId);
  const reach = run.reach;
  if (!reach) return;
  if (holdsOnDevice(reach)) {
    moveOutboxToDevice(sessionId);
    return;
  }
  const { pin } = reach;
  const api = threadCommentsApi();
  if (!api || !pin) return;
  const chat = outboxChat(sessionId);
  const ready = (id: string) => !run.busy.has(id) && !run.waiting.has(id);
  for (const entry of chat.comments) {
    const { id } = entry.comment;
    if (!entry.failure && ready(id)) runTask(sessionId, id, () => sendCreate(sessionId, id, api, pin));
  }
  for (const { commentId } of chat.changes) {
    if (ready(commentId)) runTask(sessionId, commentId, () => sendChange(sessionId, commentId, api, pin));
  }
  // A create still out may land yet: its delete waits for the answer.
  if (deletesToSend(sessionId).length && ready(DELETE_SWEEP)) {
    runTask(sessionId, DELETE_SWEEP, () => sendDeletes(sessionId, api, pin));
  }
}

function deletesToSend(sessionId: string): string[] {
  const busy = runOf(sessionId).busy;
  return outboxChat(sessionId).deletedClientIds.filter((id) => !busy.has(`${LOCAL_THREAD_COMMENT_ID_PREFIX}${id}`));
}

/** Tries everything unsaved now, whatever delay it was waiting for. */
export function flushThreadCommentSync(sessionId: string, reach: ThreadCommentReach): void {
  const run = runOf(sessionId);
  run.reach = reach;
  if (run.timer) clearTimeout(run.timer);
  run.timer = null;
  run.tries = 0;
  run.waiting.clear();
  sendUnsaved(sessionId);
}

/** Whether a call of this chat's comment sync is out now. */
export function threadCommentWorkInFlight(sessionId: string): ReadonlySet<Promise<void>> {
  return runOf(sessionId).work;
}

/** Whether something here still has to reach the host (a refused comment waits for the person). */
export function hasUnsavedThreadComments(sessionId: string): boolean {
  const chat = outboxChat(sessionId);
  return chat.changes.length > 0 || chat.deletedClientIds.length > 0 || chat.comments.some((entry) => !entry.failure);
}

/**
 * The chat's computer rests: what it had not saved waits on this device for a
 * send, so no retry wakes it. A call still out keeps its entry until it ends.
 */
export function moveOutboxToDevice(sessionId: string): void {
  const run = runOf(sessionId);
  if (run.timer) clearTimeout(run.timer);
  run.timer = null;
  run.waiting.clear();
  const chat = outboxChat(sessionId);
  const moves = (entry: OutboxComment) => !entry.failure && !run.busy.has(entry.comment.id);
  const comments = chat.comments.filter(moves);
  const changes = chat.changes.filter((change) => !run.busy.has(change.commentId));
  const gone = run.busy.has(DELETE_SWEEP) ? [] : deletesToSend(sessionId);
  if (!comments.length && !changes.length && !gone.length) return;
  holdUnsavedOnDevice(sessionId, {
    comments: comments.map((entry) => ({ comment: entry.comment, tried: entry.attempted })),
    changes,
    gone,
  });
  saveOutbox(sessionId, (latest) => ({
    comments: latest.comments.filter((entry) => !comments.some((moved) => moved.comment.id === entry.comment.id)),
    changes: latest.changes.filter((change) => !changes.some((moved) => sameHeldChange(moved, change))),
    deletedClientIds: latest.deletedClientIds.filter((id) => !gone.includes(id)),
  }));
}

// ── The three calls ──

/** The create call for a comment made here, with its client id. */
export function threadCommentCreateArgs(comment: ChatThreadComment) {
  const { sessionId, messageKey, messageExcerpt, anchor, body, clientId } = comment;
  return { sessionId, messageKey, messageExcerpt, anchor, body, ...(clientId ? { clientId } : {}) };
}

/**
 * The host comment that is this one, saved by a try whose answer never came
 * back. Its client id names it. Only an older host, which drops client ids,
 * is matched by content: not there before the first try, and not the copy of
 * another comment made here.
 */
function hostCopyOf(sessionId: string, entry: OutboxComment, host: readonly ChatThreadComment[]): ChatThreadComment | null {
  const { comment, knownHostIds } = entry;
  const exact = host.find((candidate) => candidate.clientId === comment.clientId);
  if (exact) return exact;
  if (!entry.attempted || !knownHostIds || runOf(sessionId).keepsClientIds) return null;
  const quote = threadCommentQuoteText(comment.anchor);
  return host.find((candidate) => (
    !candidate.clientId
    && !knownHostIds.includes(candidate.id)
    && !hostCommentIsSettled(candidate.id)
    && candidate.messageKey === comment.messageKey
    && candidate.body.trim() === comment.body.trim()
    && threadCommentQuoteText(candidate.anchor) === quote
  )) ?? null;
}

/** The host has this comment: its copy takes over, and an edit made meanwhile follows as a change. */
function settleComment(sessionId: string, localId: string, copy: ChatThreadComment): void {
  const entry = outboxComment(sessionId, localId);
  if (!entry) return;
  rememberSettledComment(copy.id, entry.comment.clientId!);
  runOf(sessionId).waiting.delete(localId);
  const { body, includeInNextSend } = entry.comment;
  const change: HeldChange = {
    commentId: copy.id,
    // The host's own: a send can leave out only an id the host knows.
    clientId: copy.clientId,
    ...(entry.bodyEdited && body !== copy.body ? { body } : {}),
    ...(entry.tickEdited && includeInNextSend !== copy.includeInNextSend ? { includeInNextSend } : {}),
  };
  const changed = change.body !== undefined || change.includeInNextSend !== undefined;
  saveOutbox(sessionId, (chat) => ({
    comments: chat.comments.filter((other) => other.comment.id !== localId),
    ...(changed ? { changes: [...chat.changes.filter((other) => other.commentId !== copy.id), change] } : {}),
  }));
}

async function sendCreate(
  sessionId: string,
  localId: string,
  api: ThreadCommentsApi,
  pin: OpenProjectBinding,
): Promise<{ linkFailed: boolean }> {
  const run = runOf(sessionId);
  const before = outboxComment(sessionId, localId);
  if (!before) return { linkFailed: false };
  if (!before.attempted) patchOutboxComment(sessionId, localId, { attempted: true });
  try {
    // A host that keeps client ids answers a repeat with the comment it made.
    // An older one would make a second, so its list is read first.
    if (before.attempted && !run.keepsClientIds && before.knownHostIds) {
      const list = await withChatPin(pin, (chatPin) => api.list({ sessionId }, chatPin));
      const entry = outboxComment(sessionId, localId);
      const copy = entry && Array.isArray(list) ? hostCopyOf(sessionId, entry, list) : null;
      if (copy) {
        settleComment(sessionId, localId, copy);
        addHostComment(sessionId, copy);
        return { linkFailed: false };
      }
    }
    // Deleted here, or settled by the host's own update, while that read was out.
    const entry = outboxComment(sessionId, localId);
    if (!entry) return { linkFailed: false };
    const saved = await withChatPin(pin, (chatPin) => withInvalidatedBundledThreadComments(
      sessionId,
      chatPin,
      () => api.create(threadCommentCreateArgs(entry.comment), chatPin),
    ));
    if (saved?.clientId) run.keepsClientIds = true;
    // No entry left: the host's update came before this answer and settled it
    // (a send may have taken it since), or it was deleted here, and then its
    // client id is in `deletedClientIds` and the sweep removes the copy.
    if (!saved?.id) return { linkFailed: true };
    if (!outboxComment(sessionId, localId)) return { linkFailed: false };
    settleComment(sessionId, localId, saved);
    addHostComment(sessionId, saved);
    return { linkFailed: false };
  } catch (error) {
    const entry = outboxComment(sessionId, localId);
    if (!entry) return { linkFailed: false };
    if (isThreadCommentGone(error)) {
      // A send took it, or it was deleted elsewhere: it left once.
      saveOutbox(sessionId, (chat) => ({ comments: chat.comments.filter((other) => other.comment.id !== localId) }));
      void refreshThreadComments(sessionId, pin);
      return { linkFailed: false };
    }
    if (isTransientThreadCommentError(error)) return { linkFailed: true };
    console.warn("[thread-comments] create-refused", { sessionId, error: threadCommentRawError(error) });
    patchOutboxComment(sessionId, localId, { failure: { error: threadCommentError(error).text, discard: false } });
    return { linkFailed: false };
  }
}

/**
 * Clears cached bundled thread comments both before and after a host write so
 * neither an earlier bundle nor an intervening read while the write was in
 * flight can survive as a stale warm-reselect hit.
 */
export async function withInvalidatedBundledThreadComments<T>(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  run: () => Promise<T>,
): Promise<T> {
  clearCachedBundledThreadComments(sessionId, pin);
  try {
    return await run();
  } finally {
    clearCachedBundledThreadComments(sessionId, pin);
  }
}

/** The host saved this comment; its own update may have brought it already. */
export function addHostComment(sessionId: string, saved: ChatThreadComment): void {
  if (hostThreadComments(sessionId)?.some((comment) => comment.id === saved.id)) return;
  changeHostThreadComments(sessionId, (host) => [...host, saved]);
}

/** Runs one change (an edit, a tick or a delete of a host comment) through `write` and shows its result. */
export async function writeThreadCommentChange(
  sessionId: string,
  api: ThreadCommentsApi,
  change: HeldChange,
  write: <T>(call: (pin: OpenProjectBinding) => Promise<T>) => Promise<T>,
): Promise<void> {
  const { commentId, deleted, clientId: _clientId, ...patch } = change;
  try {
    if (!deleted) {
      const saved = await write((pin) => withInvalidatedBundledThreadComments(
        sessionId,
        pin,
        () => api.update({ sessionId, commentId, ...patch }, pin),
      ));
      // Before the first list too: a read already out must not put the old text back.
      if (saved?.id) {
        changeHostThreadComments(sessionId, (host) => host.map((comment) => (comment.id === saved.id ? saved : comment)));
      }
      return;
    }
    await write((pin) => withInvalidatedBundledThreadComments(
      sessionId,
      pin,
      () => api.delete({ sessionId, commentId }, pin),
    ));
  } catch (error) {
    if (!isThreadCommentGone(error)) throw error;
  }
  changeHostThreadComments(sessionId, (host) => host.filter((comment) => comment.id !== commentId));
}

/** A change is done (or refused), unless it changed again while the call was out. */
function dropChange(sessionId: string, change: HeldChange): void {
  saveOutbox(sessionId, (chat) => ({ changes: chat.changes.filter((other) => !sameHeldChange(other, change)) }));
}

async function sendChange(
  sessionId: string,
  commentId: string,
  api: ThreadCommentsApi,
  pin: OpenProjectBinding,
): Promise<{ linkFailed: boolean }> {
  const change = outboxChange(sessionId, commentId);
  if (!change) return { linkFailed: false };
  try {
    await writeThreadCommentChange(sessionId, api, change, (call) => withChatPin(pin, call));
    dropChange(sessionId, change);
  } catch (error) {
    if (isTransientThreadCommentError(error)) return { linkFailed: true };
    console.warn("[thread-comments] change-refused", { sessionId, deleted: change.deleted === true, error: threadCommentRawError(error) });
    dropChange(sessionId, change);
    runOf(sessionId).refused.set(commentId, threadCommentError(error).text);
    void refreshThreadComments(sessionId, pin);
  }
  return { linkFailed: false };
}

/** Deletes the host's copies of comments deleted here while their create was out or its answer was lost. */
async function sendDeletes(
  sessionId: string,
  api: ThreadCommentsApi,
  pin: OpenProjectBinding,
): Promise<{ linkFailed: boolean }> {
  const targets = new Set(deletesToSend(sessionId));
  const forget = () => saveOutbox(sessionId, (chat) => ({
    deletedClientIds: chat.deletedClientIds.filter((id) => !targets.has(id)),
  }));
  try {
    const list = await withChatPin(pin, (chatPin) => api.list({ sessionId }, chatPin));
    const copies = (Array.isArray(list) ? list : []).filter((comment) => comment.clientId && targets.has(comment.clientId));
    for (const copy of copies) {
      await writeThreadCommentChange(sessionId, api, { commentId: copy.id, deleted: true }, (call) => withChatPin(pin, call));
    }
  } catch (error) {
    if (isTransientThreadCommentError(error)) return { linkFailed: true };
    // The host won't delete it: the comment shows again instead of holding up every later one.
    console.warn("[thread-comments] delete-refused", { sessionId, error: threadCommentRawError(error) });
    void refreshThreadComments(sessionId, pin);
  }
  forget();
  return { linkFailed: false };
}

// A new host list settles what is unconfirmed here.
settleHostListsWith((sessionId, host) => {
  const run = runOf(sessionId);
  if (host.some((comment) => comment.clientId)) run.keepsClientIds = true;
  const chat = outboxChat(sessionId);
  for (const entry of chat.comments) {
    if (entry.failure?.discard) continue;
    // With its first create still out, only the client id proves the copy is this comment's.
    const copy = run.busy.has(entry.comment.id)
      ? host.find((comment) => comment.clientId === entry.comment.clientId)
      : hostCopyOf(sessionId, entry, host);
    if (copy) settleComment(sessionId, entry.comment.id, copy);
  }
  // A change to a comment the host no longer has, a stale guest tick whose body
  // revision moved on, or one the host already has as changed is done.
  const done = outboxChat(sessionId).changes.filter((change) => {
    if (run.busy.has(change.commentId)) return false;
    const current = host.find((comment) => comment.id === change.commentId);
    if (!current) return true;
    if (change.deleted) return false;
    if (threadCommentMovedOn(current, change.expectedRevision)) return true;
    return (change.body === undefined || change.body === current.body)
      && (change.includeInNextSend === undefined || change.includeInNextSend === current.includeInNextSend);
  });
  if (done.length) {
    saveOutbox(sessionId, (latest) => ({ changes: latest.changes.filter((change) => !done.includes(change)) }));
  }
  for (const change of heldChat(sessionId).changes) {
    const current = host.find((comment) => comment.id === change.commentId);
    if (current && threadCommentMovedOn(current, change.expectedRevision)) dropHeldChange(sessionId, change);
  }
  if (hasUnsavedThreadComments(sessionId)) queueMicrotask(() => sendUnsaved(sessionId));
});

// ── What the person does. Each shows at once, and throws a sentence when it can't be done ──

export function createThreadComment(
  sessionId: string,
  fields: Pick<ChatThreadComment, "messageKey" | "messageExcerpt" | "anchor" | "body">,
  reach: ThreadCommentReach,
): void {
  if (holdsOnDevice(reach)) {
    holdNewAgainst(sessionId, hostThreadComments(sessionId) ?? [], fields);
    return;
  }
  const at = new Date().toISOString();
  const clientId = newThreadCommentClientId();
  const entry: OutboxComment = {
    comment: {
      ...fields,
      id: `${LOCAL_THREAD_COMMENT_ID_PREFIX}${clientId}`,
      sessionId,
      includeInNextSend: true,
      createdAt: at,
      updatedAt: at,
      clientId,
    },
    knownHostIds: hydratedHostThreadComments(sessionId)?.map((comment) => comment.id) ?? null,
    attempted: false,
    bodyEdited: false,
    tickEdited: false,
    failure: null,
  };
  saveOutbox(sessionId, (chat) => ({ comments: [...chat.comments, entry] }));
  runOf(sessionId).reach = reach;
  sendUnsaved(sessionId);
}

/** A change to a host comment waits here while the computer rests, and after that while an earlier one still does. */
function changeWaitsForSend(sessionId: string, commentId: string, reach: ThreadCommentReach): boolean {
  if (holdsOnDevice(reach)) {
    // In the order they were made: what the outbox had goes ahead of it.
    moveOutboxToDevice(sessionId);
    return true;
  }
  return threadCommentChangeHeldOnDevice(sessionId, commentId);
}

export function changeThreadComment(
  sessionId: string,
  commentId: string,
  patch: { body?: string; includeInNextSend?: boolean },
  reach: ThreadCommentReach,
): void {
  const id = currentThreadCommentId(sessionId, commentId);
  if (isDeviceHeldThreadComment(id)) {
    updateHeldThreadComment(sessionId, id, patch);
    return;
  }
  const run = runOf(sessionId);
  if (isLocalThreadComment(id)) {
    const entry = outboxComment(sessionId, id);
    if (!entry) throw new Error(THREAD_COMMENT_MISSING_MESSAGE);
    const body = patch.body === undefined ? entry.comment.body : cleanThreadCommentBody(patch.body);
    if (!body) throw new Error("A comment cannot be empty. Delete it instead.");
    patchOutboxComment(sessionId, id, {
      comment: {
        ...entry.comment,
        body,
        includeInNextSend: patch.includeInNextSend ?? entry.comment.includeInNextSend,
        updatedAt: new Date().toISOString(),
      },
      bodyEdited: entry.bodyEdited || (entry.attempted && body !== entry.comment.body),
      tickEdited: entry.tickEdited || patch.includeInNextSend !== undefined,
    });
  } else {
    const host = hostThreadComments(sessionId) ?? [];
    if (changeWaitsForSend(sessionId, id, reach)) {
      holdChangeAgainst(sessionId, host, id, patch);
      return;
    }
    const change = mergeCommentChange(host.find((comment) => comment.id === id), outboxChange(sessionId, id), patch);
    run.refused.delete(id);
    saveOutbox(sessionId, (chat) => ({ changes: [...chat.changes.filter((other) => other.commentId !== id), change] }));
  }
  run.reach = reach;
  sendUnsaved(sessionId);
}

export function deleteThreadComment(sessionId: string, commentId: string, reach: ThreadCommentReach): void {
  const id = currentThreadCommentId(sessionId, commentId);
  if (isDeviceHeldThreadComment(id)) {
    deleteHeldThreadComment(sessionId, id);
    return;
  }
  const run = runOf(sessionId);
  if (isLocalThreadComment(id)) {
    const entry = outboxComment(sessionId, id);
    if (!entry) return;
    saveOutbox(sessionId, (chat) => ({
      comments: chat.comments.filter((other) => other.comment.id !== id),
      deletedClientIds: entry.attempted ? [...chat.deletedClientIds, entry.comment.clientId!] : chat.deletedClientIds,
    }));
  } else {
    if (changeWaitsForSend(sessionId, id, reach)) {
      holdDeleteAgainst(sessionId, hostThreadComments(sessionId) ?? [], id);
      return;
    }
    const clientId = hostThreadComments(sessionId)?.find((comment) => comment.id === id)?.clientId;
    run.refused.delete(id);
    saveOutbox(sessionId, (chat) => ({
      changes: [...chat.changes.filter((other) => other.commentId !== id), { commentId: id, clientId, deleted: true }],
    }));
  }
  run.reach = reach;
  sendUnsaved(sessionId);
}

/** Saves a refused comment again, with the same client id. */
export function retryFailedThreadComment(sessionId: string, commentId: string, reach: ThreadCommentReach): void {
  const entry = outboxComment(sessionId, commentId);
  if (!entry?.failure || entry.failure.discard) return;
  patchOutboxComment(sessionId, commentId, { failure: null });
  flushThreadCommentSync(sessionId, reach);
}

/**
 * Drops a comment the host refused. A try whose answer was lost may have left
 * a copy there, so that goes too. The comment leaves the list at once; when
 * the host can't be reached it comes back, marked, so Discard can run again.
 */
export function discardFailedThreadComment(sessionId: string, commentId: string, reach: ThreadCommentReach): void {
  const entry = outboxComment(sessionId, commentId);
  const { pin } = reach;
  const api = threadCommentsApi();
  if (!entry?.failure || runOf(sessionId).busy.has(commentId)) return;
  const clientId = entry.comment.clientId!;
  const withoutEntry = (comments: OutboxComment[]) => comments.filter((other) => other.comment.id !== commentId);
  // In `deletedClientIds` meanwhile, so a send or a reload leaves the copy out too.
  saveOutbox(sessionId, (chat) => ({
    comments: withoutEntry(chat.comments),
    deletedClientIds: [...chat.deletedClientIds, clientId],
  }));
  if (holdsOnDevice(reach)) {
    moveOutboxToDevice(sessionId);
    return;
  }
  if (!api || !pin) return;
  runTask(sessionId, commentId, async () => {
    let failure: OutboxComment["failure"] = null;
    try {
      const list = await withChatPin(pin, (chatPin) => api.list({ sessionId }, chatPin));
      const copy = Array.isArray(list) ? hostCopyOf(sessionId, entry, list) : null;
      if (copy) {
        await writeThreadCommentChange(sessionId, api, { commentId: copy.id, deleted: true }, (call) => withChatPin(pin, call));
      }
    } catch (error) {
      console.warn("[thread-comments] discard-failed", { sessionId, error: threadCommentRawError(error) });
      failure = { error: threadCommentError(error).text, discard: true };
    }
    saveOutbox(sessionId, (chat) => ({
      comments: failure ? [...withoutEntry(chat.comments), { ...entry, failure }] : chat.comments,
      deletedClientIds: chat.deletedClientIds.filter((id) => id !== clientId),
    }));
    return { linkFailed: false };
  });
}

// ── Reading the host's list ──

/**
 * A send can take comments, and a cancel can bring them back, while the live
 * feed is not connected. False when the host's list could not be shown.
 */
export async function reconcileThreadComments(sessionId: string, pin: OpenProjectBinding, api: ThreadCommentsApi): Promise<boolean> {
  clearCachedBundledThreadComments(sessionId, pin);
  const read = async () => {
    const list = await api.list({ sessionId }, pin);
    return Array.isArray(list) ? list : null;
  };
  // A save can overtake the read. Ask once more instead of losing that save.
  return await readHostThreadComments(sessionId, read) || await readHostThreadComments(sessionId, read);
}

export async function refreshThreadComments(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  options?: { preferOpenBundle?: boolean; connectionMark?: string; allowCachedReuse?: boolean },
): Promise<void> {
  const api = threadCommentsApi();
  if (!api || !pin) return;
  try {
    if (options?.preferOpenBundle && pin.kind === "remote") {
      const seeded = await readHostThreadComments(sessionId, async () => {
        // The sibling `loadHistory` effect of this commit starts
        // `chat.openBundle` first, so its answer can stand in for a read.
        await Promise.resolve();
        const bundle = await consumePendingOpenBundleThreadComments(sessionId, pin, {
          connectionMark: options.connectionMark,
          allowCachedReuse: options.allowCachedReuse,
        });
        return bundle.hit ? bundle.comments : null;
      });
      if (seeded) return;
    }
    await reconcileThreadComments(sessionId, pin, api);
  } catch (error) {
    // An older or offline host may have no comment actions. Keep the last list.
    if (!isTransientThreadCommentError(error)) {
      console.warn("[thread-comments] refresh-failed", { sessionId, error: threadCommentRawError(error) });
    }
  }
}

/** A pane shows this chat: its unsaved comments keep being tried until it closes. */
export function openThreadCommentChat(sessionId: string): () => void {
  const run = runOf(sessionId);
  run.openPanes += 1;
  return () => {
    run.openPanes -= 1;
  };
}

/** Forgets one chat's comment state, on this device too (tests). */
export function resetThreadCommentsForTests(sessionId: string): void {
  const run = runs.get(sessionId);
  if (run?.timer) clearTimeout(run.timer);
  runs.delete(sessionId);
  saveOutbox(sessionId, () => ({ comments: [], changes: [], deletedClientIds: [] }));
  clearHostThreadCommentsForTests(sessionId);
}

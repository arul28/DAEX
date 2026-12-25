import { useEffect, useRef, useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { SAVED_CHATS_MACHINE_PREFIX } from "../../../shared/cloudSavedChats";
import {
  LOCAL_THREAD_COMMENT_ID_PREFIX,
  MAX_THREAD_COMMENT_EXCERPT_CHARS,
  MAX_THREAD_COMMENTS_PER_SESSION,
  THREAD_COMMENT_GONE_MESSAGE,
  THREAD_COMMENT_MISSING_MESSAGE,
  cleanThreadCommentBody,
  collapseWhitespace,
  isLocalThreadComment,
  newThreadCommentClientId,
  normalizeThreadCommentAnchor,
  normalizeThreadCommentClientId,
  threadCommentQuoteText,
  threadCommentRevision,
  type ChatThreadComment,
  type ChatThreadCommentAnchor,
  type ChatThreadCommentSelection,
} from "../../../shared/threadComments";
import { ipcErrorMessage, isConnectionTroubleText } from "../../lib/format";
import { withChatPin } from "./chatMachinePin";
import { consumePendingOpenBundleThreadComments } from "./remoteChatOpenBundle";
import {
  dropAppliedHeldChange,
  dropHeldComment,
  forgetGoneHeldCopies,
  heldChat,
  heldComment,
  holdChangeAgainst,
  holdDeleteAgainst,
  holdNewAgainst,
  isDeviceHeldThreadComment,
  markHeldCommentTried,
  subscribeHeld,
  threadCommentsHeldOnDevice,
  withHeldChanges,
} from "./threadCommentsHeldOnDevice";
import { BRAND } from "../../../shared/brand";

/**
 * Pending thread comments per chat, with an optimistic outbox for instant UI
 * and resilient weak-connection sync.
 *
 * The host is the source of truth (`bySession`), updated from `openBundle`,
 * `list`, `chat_subscribe` snapshots, and `session_meta_updated`. Local user
 * mutations layer cleanly on top so:
 * - Creating, editing, toggling, and deleting comments all show at 0ms — even
 *   while a newly created comment is still saving on a slow link.
 * - Out-of-order `session_meta_updated` snapshots never clobber or snap back
 *   newer in-flight edits, toggles, or deletes (`pendingHostChangesBySession`).
 * - Transient connection failures auto-retry with backoff, survive page reloads
 *   (`ade.threadComments.pendingSync.v1`), and flush immediately on reconnect,
 *   `online`, tab visibility, or Send.
 * - Sending hides the batch from the transcript/margin/composer at 0ms while
 *   the message imprints immediately in the chat (`beginSendingThreadComments`).
 * - Comments written while a DAEX Cloud computer rests still stay on-device
 *   (`threadCommentsHeldOnDevice.ts`) and never wake the computer until Send.
 */
const EMPTY: ChatThreadComment[] = [];
const PENDING_SYNC_STORAGE_KEY = "ade.threadComments.pendingSync.v1";
const RETRY_BACKOFF_MS = [1_500, 3_000, 6_000, 12_000, 20_000] as const;

const TRANSIENT_ERROR_CODES = new Set([
  "host_unavailable",
  "disconnected",
  "not_connected",
  "connection_lost_outcome_unknown",
  "restoration_missing",
  "timeout",
]);

const PERMANENT_ERROR_CODES = new Set([
  "unsupported_action",
  "unknown_action",
  "command_rejected",
]);

const TRANSIENT_ERROR_REGEX = /\b(timeout|disconnected|not connected|not_connected|host_unavailable|connection_lost_outcome_unknown|connection lost|socket closed|network|failed to fetch|econnreset|econnrefused|etimedout|relay closed|relay unavailable|temporarily unavailable)\b/i;

const bySession = new Map<string, ChatThreadComment[]>();
/** Comments this client created whose create call has not answered yet. */
const localBySession = new Map<string, ChatThreadComment[]>();
/**
 * Effective list (host + held + pendingHostChanges + local), NOT filtered by
 * active send hiding. Read by send plumbing (`threadCommentsReadyToSend`,
 * `guestCommentsForNextSend`) so in-flight sends still inspect the batch.
 */
const effectiveBySession = new Map<string, ChatThreadComment[]>();
/** Visible list rendered by UI (effective minus active optimistic send hides). */
const visibleBySession = new Map<string, ChatThreadComment[]>();
/** Only the latest list may land, and only if no write overtook it. */
const pendingReads = new Map<string, { changed: boolean }>();
const listeners = new Set<() => void>();

type PendingHostChange = {
  commentId: string;
  body?: string;
  includeInNextSend?: boolean;
  deleted?: true;
  version: number;
  retrying?: boolean;
};

/** In-flight or retrying edits/toggles/deletes of host comments, per session. */
const pendingHostChangesBySession = new Map<string, Map<string, PendingHostChange>>();
/** Local comments that hit a transient link error and are waiting/retrying. */
const retryingLocal = new Set<string>();
/** Local comments whose `create` has been dispatched at least once (a copy may exist on host). */
const attemptedLocalClientIds = new Set<string>();
/** Edits/toggles applied to a local comment while its `create` was in flight. */
const localDirtyById = new Map<string, { body?: string; includeInNextSend?: boolean }>();
/** Client ids of deleted local comments whose copy may have landed on the host. */
const pendingDeleteClientIdsBySession = new Map<string, Set<string>>();
/** Active coalesced host-mutation workers keyed by `${sessionId}\0${commentId}`. */
const hostMutationWorkers = new Map<string, Promise<void>>();
/** Active pending-clientId-delete sweeps per session. */
const pendingDeleteWorkers = new Map<string, Promise<void>>();
/** Session-level exponential backoff retry timers and counters. */
const retryTimersBySession = new Map<string, ReturnType<typeof setTimeout>>();
const retryAttemptBySession = new Map<string, number>();
const latestPinBySession = new Map<string, OpenProjectBinding | null>();
/** Maps settled `local:<clientId>` -> host `saved.id` so open editors/actions don't lose track. */
const settledLocalIdToHostId = new Map<string, string>();
const MAX_SETTLED_ID_MAP = 500;

type SendingHideEntry = {
  token: symbol;
  ids: ReadonlySet<string>;
  clientIds: ReadonlySet<string>;
};
const sendingHiddenBySession = new Map<string, SendingHideEntry[]>();

let pendingSyncHydrated = false;

function isSavedChatPin(pin: OpenProjectBinding | null | undefined): boolean {
  return Boolean(pin && pin.kind === "remote" && pin.targetId.startsWith(SAVED_CHATS_MACHINE_PREFIX));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The host's answer for a comment that is not there anymore: a send took it, or it was deleted elsewhere. */
function commentGone(error: unknown): boolean {
  const text = errorText(error);
  return text.includes(THREAD_COMMENT_GONE_MESSAGE) || text.includes(THREAD_COMMENT_MISSING_MESSAGE);
}

/** True when a failed comment RPC looks like a flaky/offline link rather than a host refusal. */
export function isTransientCommentSyncError(error: unknown): boolean {
  if (commentGone(error)) return false;
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      if (TRANSIENT_ERROR_CODES.has(code)) return true;
      if (PERMANENT_ERROR_CODES.has(code)) return false;
    }
    const name = (error as { name?: unknown }).name;
    if (name === "UnsupportedRemoteCommandError") return false;
  }
  const raw = errorText(error);
  const cleaned = ipcErrorMessage(error) || raw;
  if (!cleaned) return true;
  return isConnectionTroubleText(cleaned) || TRANSIENT_ERROR_REGEX.test(raw);
}

function recordSettledLocalId(localId: string, hostId: string): void {
  settledLocalIdToHostId.delete(localId);
  settledLocalIdToHostId.set(localId, hostId);
  for (const oldest of settledLocalIdToHostId.keys()) {
    if (settledLocalIdToHostId.size <= MAX_SETTLED_ID_MAP) break;
    settledLocalIdToHostId.delete(oldest);
  }
}

/** Follows a `local:<clientId>` that settled to its host id while an edit/click was in flight. */
export function resolveSettledThreadCommentId(commentId: string): string {
  return settledLocalIdToHostId.get(commentId) ?? commentId;
}

function normalizeStoredLocalComment(entry: unknown, sessionId: string): ChatThreadComment | null {
  if (!entry || typeof entry !== "object") return null;
  const value = entry as Record<string, unknown>;
  const clientId = normalizeThreadCommentClientId(value.clientId);
  const anchor = normalizeThreadCommentAnchor(value.anchor);
  const body = cleanThreadCommentBody(value.body);
  const messageKey = typeof value.messageKey === "string" ? value.messageKey.trim() : "";
  if (!clientId || !anchor || !body || !messageKey) return null;
  const at = typeof value.createdAt === "string" ? value.createdAt : new Date(0).toISOString();
  return {
    id: `${LOCAL_THREAD_COMMENT_ID_PREFIX}${clientId}`,
    sessionId,
    messageKey,
    messageExcerpt: collapseWhitespace(typeof value.messageExcerpt === "string" ? value.messageExcerpt : "")
      .slice(0, MAX_THREAD_COMMENT_EXCERPT_CHARS),
    anchor,
    body,
    includeInNextSend: value.includeInNextSend !== false,
    createdAt: at,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : at,
    clientId,
  };
}

function ensurePendingSyncHydrated(): void {
  if (pendingSyncHydrated) return;
  pendingSyncHydrated = true;
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(PENDING_SYNC_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || sessionId.length > 200 || !entry || typeof entry !== "object") continue;
      const value = entry as Record<string, unknown>;
      const creates: ChatThreadComment[] = [];
      const seenLocal = new Set<string>();
      for (const item of Array.isArray(value.creates) ? value.creates : []) {
        if (creates.length >= MAX_THREAD_COMMENTS_PER_SESSION) break;
        const normalized = normalizeStoredLocalComment(item, sessionId);
        if (!normalized || seenLocal.has(normalized.id)) continue;
        seenLocal.add(normalized.id);
        creates.push(normalized);
        retryingLocal.add(normalized.id);
        if (normalized.clientId) attemptedLocalClientIds.add(normalized.clientId);
      }
      if (creates.length) {
        const existing = localBySession.get(sessionId) ?? EMPTY;
        const existingIds = new Set(existing.map((comment) => comment.id));
        localBySession.set(sessionId, [...existing, ...creates.filter((comment) => !existingIds.has(comment.id))]);
      }
      if (Array.isArray(value.changes)) {
        const map = pendingHostChangesBySession.get(sessionId) ?? new Map<string, PendingHostChange>();
        for (const item of value.changes.slice(-MAX_THREAD_COMMENTS_PER_SESSION)) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          const commentId = typeof record.commentId === "string" ? record.commentId.trim() : "";
          if (!commentId || commentId.length > 200 || isLocalThreadComment(commentId) || isDeviceHeldThreadComment(commentId)) continue;
          if (map.has(commentId)) continue;
          if (record.deleted === true) {
            map.set(commentId, { commentId, deleted: true, version: 1, retrying: true });
            continue;
          }
          const body = record.body === undefined ? undefined : cleanThreadCommentBody(record.body) || undefined;
          const includeInNextSend = typeof record.includeInNextSend === "boolean" ? record.includeInNextSend : undefined;
          if (body !== undefined || includeInNextSend !== undefined) {
            map.set(commentId, {
              commentId,
              ...(body !== undefined ? { body } : {}),
              ...(includeInNextSend !== undefined ? { includeInNextSend } : {}),
              version: 1,
              retrying: true,
            });
          }
        }
        if (map.size) pendingHostChangesBySession.set(sessionId, map);
      }
      if (Array.isArray(value.deleteClientIds)) {
        const set = pendingDeleteClientIdsBySession.get(sessionId) ?? new Set<string>();
        for (const item of value.deleteClientIds.slice(-MAX_THREAD_COMMENTS_PER_SESSION)) {
          const clientId = normalizeThreadCommentClientId(item);
          if (clientId) set.add(clientId);
        }
        if (set.size) pendingDeleteClientIdsBySession.set(sessionId, set);
      }
    }
  } catch {
    // Blocked or torn storage: proceed cleanly in memory.
  }
}

function persistPendingSync(): void {
  if (typeof window === "undefined") return;
  try {
    const sessions = new Set<string>([
      ...localBySession.keys(),
      ...pendingHostChangesBySession.keys(),
      ...pendingDeleteClientIdsBySession.keys(),
    ]);
    const out: Record<string, {
      creates?: ChatThreadComment[];
      changes?: Array<Omit<PendingHostChange, "version" | "retrying">>;
      deleteClientIds?: string[];
    }> = {};
    for (const sessionId of sessions) {
      // Only persist local creates that are actively syncing/retrying (not permanently refused).
      const creates = (localBySession.get(sessionId) ?? EMPTY).filter(
        (comment) => !failedLocal.has(comment.id) && (retryingLocal.has(comment.id) || savingLocalIds.has(comment.id)),
      );
      const changes = [...(pendingHostChangesBySession.get(sessionId)?.values() ?? [])].map((change) => (
        change.deleted
          ? { commentId: change.commentId, deleted: true as const }
          : {
              commentId: change.commentId,
              ...(change.body !== undefined ? { body: change.body } : {}),
              ...(change.includeInNextSend !== undefined ? { includeInNextSend: change.includeInNextSend } : {}),
            }
      ));
      const deleteClientIds = [...(pendingDeleteClientIdsBySession.get(sessionId) ?? [])];
      if (!creates.length && !changes.length && !deleteClientIds.length) continue;
      out[sessionId] = {
        ...(creates.length ? { creates } : {}),
        ...(changes.length ? { changes } : {}),
        ...(deleteClientIds.length ? { deleteClientIds } : {}),
      };
    }
    if (Object.keys(out).length > 0) {
      window.localStorage.setItem(PENDING_SYNC_STORAGE_KEY, JSON.stringify(out));
    } else {
      window.localStorage.removeItem(PENDING_SYNC_STORAGE_KEY);
    }
  } catch {
    // Storage unavailable or full: in-memory outbox still retries.
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function applyPendingHostChanges(host: ChatThreadComment[], changes: ReadonlyMap<string, PendingHostChange>): ChatThreadComment[] {
  if (!changes.size) return host;
  const next: ChatThreadComment[] = [];
  for (const comment of host) {
    const change = changes.get(comment.id);
    if (!change) {
      next.push(comment);
      continue;
    }
    if (change.deleted) continue;
    next.push({
      ...comment,
      ...(change.body !== undefined ? { body: change.body } : {}),
      ...(change.includeInNextSend !== undefined ? { includeInNextSend: change.includeInNextSend } : {}),
    });
  }
  return next;
}

function filterHiddenForSend(comments: ChatThreadComment[], entries: readonly SendingHideEntry[] | undefined): ChatThreadComment[] {
  if (!entries?.length || !comments.length) return comments;
  return comments.filter((comment) => {
    for (const entry of entries) {
      if (entry.ids.has(comment.id)) return false;
      if (comment.clientId && entry.clientIds.has(comment.clientId)) return false;
    }
    return true;
  });
}

function rebuild(sessionId: string): void {
  let host = bySession.get(sessionId) ?? EMPTY;
  const local = localBySession.get(sessionId) ?? EMPTY;
  const held = heldChat(sessionId);
  const pendingChanges = pendingHostChangesBySession.get(sessionId);
  const pendingDeleteClientIds = pendingDeleteClientIdsBySession.get(sessionId);
  // A comment whose Discard could not delete the host's copy shows once, as
  // the failed local comment, not also as that copy.
  const shadowed = new Set<string>();
  for (const comment of local) {
    if (comment.clientId && (failedLocal.get(comment.id)?.discard || retryingLocal.has(comment.id) || savingLocalIds.has(comment.id))) {
      shadowed.add(comment.clientId);
    }
  }
  // So does a copy a lost hand-over answer left on the host: once, as the
  // comment this device holds (its text is the newest), and not at all after
  // it was deleted here.
  for (const comment of held.comments) if (comment.clientId) shadowed.add(comment.clientId);
  for (const clientId of held.gone) shadowed.add(clientId);
  if (pendingDeleteClientIds) for (const clientId of pendingDeleteClientIds) shadowed.add(clientId);
  if (shadowed.size) host = host.filter((comment) => !comment.clientId || !shadowed.has(comment.clientId));
  // A host comment changed or deleted here while the computer rested shows as
  // changed; the next send applies the change there first.
  if (held.changes.length) host = withHeldChanges(host, held.changes);
  // In-flight or retrying local edits/toggles/deletes always layer over host
  // snapshots so out-of-order `session_meta_updated` events never snap them back.
  if (pendingChanges?.size) host = applyPendingHostChanges(host, pendingChanges);
  const effective = local.length || held.comments.length ? [...host, ...held.comments, ...local] : host;
  effectiveBySession.set(sessionId, effective);
  visibleBySession.set(sessionId, filterHiddenForSend(effective, sendingHiddenBySession.get(sessionId)));
}

function publish(sessionId: string): void {
  rebuild(sessionId);
  notify();
}

// What this device holds shows through this store's list: every change to it
// (a save here, or another window's) rebuilds the chats it touched.
subscribeHeld((sessionIds) => {
  for (const sessionId of sessionIds) rebuild(sessionId);
  notify();
});

/**
 * The holds of `threadCommentsHeldOnDevice.ts`, checked against the host's
 * latest list for the chat. Each shows through `subscribeHeld` above.
 */
export function holdThreadCommentOnDevice(
  sessionId: string,
  fields: Pick<ChatThreadComment, "messageKey" | "messageExcerpt" | "anchor" | "body">,
): ChatThreadComment {
  return holdNewAgainst(sessionId, bySession.get(sessionId) ?? EMPTY, fields);
}

export function holdThreadCommentChange(
  sessionId: string,
  commentId: string,
  patch: { body?: string; includeInNextSend?: boolean },
): ChatThreadComment {
  return holdChangeAgainst(sessionId, bySession.get(sessionId) ?? EMPTY, commentId, patch);
}

export function holdThreadCommentDelete(sessionId: string, commentId: string): { deleted: boolean } {
  return holdDeleteAgainst(sessionId, bySession.get(sessionId) ?? EMPTY, commentId);
}

export function setThreadComments(sessionId: string, comments: ChatThreadComment[]): void {
  // A full host snapshot supersedes any read that was already in flight.
  pendingReads.delete(sessionId);
  updateThreadComments(sessionId, comments);
}

function updateThreadComments(sessionId: string, comments: ChatThreadComment[]): void {
  bySession.set(sessionId, comments);
  const pending = pendingReads.get(sessionId);
  if (pending) pending.changed = true;
  if (comments.some((comment) => typeof comment.clientId === "string")) hostKeepsClientIds.add(sessionId);
  // Drop pending host changes for comments the host already removed (sent or deleted elsewhere).
  const pendingChanges = pendingHostChangesBySession.get(sessionId);
  if (pendingChanges?.size) {
    const presentIds = new Set(comments.map((comment) => comment.id));
    let pruned = false;
    for (const [commentId, change] of pendingChanges) {
      if (!presentIds.has(commentId) && !hostMutationWorkers.has(hostMutationKey(sessionId, commentId))) {
        pendingChanges.delete(commentId);
        pruned = true;
      } else if (
        !change.deleted
        && !hostMutationWorkers.has(hostMutationKey(sessionId, commentId))
      ) {
        const hostComment = comments.find((entry) => entry.id === commentId);
        if (
          hostComment
          && (change.body === undefined || change.body === hostComment.body)
          && (change.includeInNextSend === undefined || change.includeInNextSend === hostComment.includeInNextSend)
        ) {
          pendingChanges.delete(commentId);
          pruned = true;
        }
      }
    }
    if (!pendingChanges.size) pendingHostChangesBySession.delete(sessionId);
    if (pruned) persistPendingSync();
  }
  dropLocalCommentsTheHostHas(sessionId);
  // If a deleted local comment's copy showed up on the host, sweep it now.
  const pendingDeletes = pendingDeleteClientIdsBySession.get(sessionId);
  const latestPin = latestPinBySession.get(sessionId);
  if (pendingDeletes?.size && latestPin && !isSavedChatPin(latestPin)) {
    if (comments.some((comment) => comment.clientId != null && pendingDeletes.has(comment.clientId))) {
      void runPendingClientIdDeletes(sessionId, latestPin);
    }
  }
  publish(sessionId);
}

/**
 * Local comments whose create (or discard) failed permanently. They stay in the
 * list (with Retry and Discard) instead of vanishing, never ride a send, and
 * keep what an older host needs to find a save that landed after all: the host
 * ids that existed before the first attempt.
 */
type FailedLocalComment = { error: string; knownHostIds: ReadonlySet<string> | null; discard: boolean };
const failedLocal = new Map<string, FailedLocalComment>();
/**
 * Host ids present when each local comment was first created. Only an older
 * host (one that drops `clientId`) needs it. Null when the chat's host list
 * had not loaded yet: with no baseline, an older comment with the same text
 * would pass for this one's copy, so no host copy is matched by content.
 */
const knownHostIdsByLocal = new Map<string, ReadonlySet<string> | null>();
/** Chats whose host keeps `clientId` (a create answer or list carried one): no content matching there. */
const hostKeepsClientIds = new Set<string>();
/**
 * Host ids that already settled a local comment. On an older host two
 * comments with the same quote and body look alike; one host copy is never
 * handed to a second local comment.
 */
const claimedHostIds = new Set<string>();
const MAX_CLAIMED_HOST_IDS = 500;

function claimHostId(hostId: string): void {
  claimedHostIds.delete(hostId);
  claimedHostIds.add(hostId);
  for (const oldest of claimedHostIds) {
    if (claimedHostIds.size <= MAX_CLAIMED_HOST_IDS) break;
    claimedHostIds.delete(oldest);
  }
}

/** The reason a local comment failed to save (or to discard), or null while it is fine. */
export function threadCommentSaveError(commentId: string): string | null {
  return failedLocal.get(commentId)?.error ?? null;
}

/** True when the failure shown is a Discard that could not reach the host (Discard again retries it). */
export function threadCommentDiscardFailed(commentId: string): boolean {
  return failedLocal.get(commentId)?.discard === true;
}

/** True when a comment or edit is retrying in the background after a transient link hiccup. */
export function threadCommentIsSyncing(sessionId: string, commentId: string): boolean {
  if (retryingLocal.has(commentId)) return true;
  return pendingHostChangesBySession.get(sessionId)?.get(commentId)?.retrying === true;
}

/**
 * The host comment that is this local comment, saved by an attempt whose
 * answer never came back. Its `clientId` names it. Only on an older host,
 * which drops `clientId`, is it matched by content: a comment that was not
 * there before the first attempt, has no client id, and settled no other
 * local comment.
 */
function hostCopyOf(
  sessionId: string,
  local: ChatThreadComment,
  host: readonly ChatThreadComment[],
  known: ReadonlySet<string> | null,
): ChatThreadComment | null {
  const exact = local.clientId ? host.find((comment) => comment.clientId === local.clientId) : undefined;
  if (exact) return exact;
  if (!known || hostKeepsClientIds.has(sessionId)) return null;
  const quote = threadCommentQuoteText(local.anchor);
  return host.find((comment) => (
    !comment.clientId
    && !known.has(comment.id)
    && !claimedHostIds.has(comment.id)
    && comment.messageKey === local.messageKey
    && comment.body.trim() === local.body.trim()
    && threadCommentQuoteText(comment.anchor) === quote
  )) ?? null;
}

function dropLocal(sessionId: string, localId: string): void {
  const remaining = (localBySession.get(sessionId) ?? EMPTY).filter((comment) => comment.id !== localId);
  if (remaining.length) localBySession.set(sessionId, remaining);
  else localBySession.delete(sessionId);
  failedLocal.delete(localId);
  retryingLocal.delete(localId);
  knownHostIdsByLocal.delete(localId);
  localDirtyById.delete(localId);
}

/**
 * Transfers any edits/toggles made on a `local:<clientId>` while its `create`
 * was in flight onto the newly landed host comment id, without losing a beat.
 */
function carryOverDirtyLocalToHost(
  sessionId: string,
  local: ChatThreadComment,
  hostCopy: ChatThreadComment,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string,
): void {
  const dirty = localDirtyById.get(local.id);
  const bodyDiffers = dirty?.body !== undefined && local.body !== hostCopy.body;
  const includeDiffers = dirty?.includeInNextSend !== undefined && local.includeInNextSend !== hostCopy.includeInNextSend;
  if (!bodyDiffers && !includeDiffers) return;
  const map = pendingHostChangesBySession.get(sessionId) ?? new Map<string, PendingHostChange>();
  const existing = map.get(hostCopy.id);
  map.set(hostCopy.id, {
    commentId: hostCopy.id,
    ...(bodyDiffers ? { body: local.body } : existing?.body !== undefined ? { body: existing.body } : {}),
    ...(includeDiffers
      ? { includeInNextSend: local.includeInNextSend }
      : existing?.includeInNextSend !== undefined ? { includeInNextSend: existing.includeInNextSend } : {}),
    version: (existing?.version ?? 0) + 1,
  });
  pendingHostChangesBySession.set(sessionId, map);
  persistPendingSync();
  const effectivePin = pin ?? latestPinBySession.get(sessionId);
  if (effectivePin && !isSavedChatPin(effectivePin)) {
    void runHostMutationWorker(sessionId, hostCopy.id, effectivePin, describeError);
  }
}

/**
 * A local comment the host's list now holds was saved: the host's copy
 * replaces it. A copy named by its client id replaces any local comment; a
 * content match (older host) only a failed or retrying one.
 */
function dropLocalCommentsTheHostHas(sessionId: string): void {
  const host = bySession.get(sessionId) ?? EMPTY;
  let droppedAny = false;
  for (const local of localBySession.get(sessionId) ?? EMPTY) {
    const failed = failedLocal.get(local.id);
    if (failed?.discard) continue;
    const known = failed?.knownHostIds ?? knownHostIdsByLocal.get(local.id) ?? null;
    const copy = failed || retryingLocal.has(local.id)
      ? hostCopyOf(sessionId, local, host, known)
      : local.clientId ? host.find((comment) => comment.clientId === local.clientId) ?? null : null;
    if (!copy) continue;
    claimHostId(copy.id);
    recordSettledLocalId(local.id, copy.id);
    carryOverDirtyLocalToHost(sessionId, local, copy, latestPinBySession.get(sessionId), defaultDescribeError);
    dropLocal(sessionId, local.id);
    droppedAny = true;
  }
  if (droppedAny) persistPendingSync();
}

function defaultDescribeError(error: unknown): string {
  return ipcErrorMessage(error) || errorText(error) || `${BRAND.NAME} didn't hear back from the chat's machine.`;
}

/**
 * Shows a comment before the host has saved it. Returns `settle`: pass the
 * host's comment on success (it joins the list unless an update already
 * brought it). On failure pass null and the error: the comment stays, marked
 * failed (`threadCommentSaveError`), unless the host's list shows it landed
 * anyway. Null with no error drops it. `clientId` goes with the create, so a
 * retry or a discard can find a save whose answer was lost.
 */
export function addLocalThreadComment(
  sessionId: string,
  fields: Omit<ChatThreadComment, "id" | "sessionId" | "includeInNextSend" | "createdAt" | "updatedAt" | "clientId">,
): ((saved?: ChatThreadComment | null, error?: string) => void) & { localId: string; clientId: string } {
  ensurePendingSyncHydrated();
  const at = new Date().toISOString();
  const clientId = newThreadCommentClientId();
  const local: ChatThreadComment = {
    ...fields,
    id: `${LOCAL_THREAD_COMMENT_ID_PREFIX}${clientId}`,
    sessionId,
    includeInNextSend: true,
    createdAt: at,
    updatedAt: at,
    clientId,
  };
  const hostList = bySession.get(sessionId);
  knownHostIdsByLocal.set(local.id, hostList ? new Set(hostList.map((comment) => comment.id)) : null);
  localBySession.set(sessionId, [...(localBySession.get(sessionId) ?? EMPTY), local]);
  publish(sessionId);
  return Object.assign(settleLocal(sessionId, local), { localId: local.id, clientId });
}

/** Whether the host's comment list for this chat has loaded at least once. */
export function threadCommentListLoaded(sessionId: string): boolean {
  return bySession.has(sessionId);
}

/**
 * A comment saved before the chat's list loaded has no known host ids, so on
 * an older host a lost answer could not be told from a real failure. Once the
 * list is read (before that comment's create is sent, so it cannot hold its
 * own copy), the comment takes it as its baseline.
 */
export function captureThreadCommentBaseline(sessionId: string, localId: string): void {
  if (knownHostIdsByLocal.get(localId) != null) return;
  const hostList = bySession.get(sessionId);
  if (hostList) knownHostIdsByLocal.set(localId, new Set(hostList.map((comment) => comment.id)));
}

function settleLocal(sessionId: string, local: ChatThreadComment) {
  return (saved?: ChatThreadComment | null, error?: string) => {
    const latestLocal = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === local.id);
    // Gone while the call was out (the host's list brought it, or a discard/delete): nothing to settle.
    if (!latestLocal) return;
    const host = bySession.get(sessionId) ?? EMPTY;
    const known = knownHostIdsByLocal.get(local.id) ?? null;
    const copy = saved ?? (error ? hostCopyOf(sessionId, latestLocal, host, known) : null);
    if (!copy && error) {
      retryingLocal.delete(local.id);
      failedLocal.set(local.id, { error, knownHostIds: known, discard: false });
      persistPendingSync();
      publish(sessionId);
      return;
    }
    if (saved?.clientId) hostKeepsClientIds.add(sessionId);
    if (copy) {
      claimHostId(copy.id);
      recordSettledLocalId(local.id, copy.id);
      carryOverDirtyLocalToHost(sessionId, latestLocal, copy, latestPinBySession.get(sessionId), defaultDescribeError);
    }
    dropLocal(sessionId, local.id);
    persistPendingSync();
    if (saved && !host.some((comment) => comment.id === saved.id)) {
      updateThreadComments(sessionId, [...host, saved]);
      return;
    }
    publish(sessionId);
  };
}

/** The create call for a local comment, with its client id. */
function createArgsFor(sessionId: string, local: ChatThreadComment) {
  const { messageKey, messageExcerpt, anchor, body, clientId } = local;
  return { sessionId, messageKey, messageExcerpt, anchor, body, ...(clientId ? { clientId } : {}) };
}

/**
 * Saves (create, retry, edit, toggle, delete, or discard) whose host call has
 * not answered, per chat. A send waits for them (`flushThreadCommentsForSend`),
 * so every recent comment change reaches the host before the message does.
 */
const savesInFlight = new Map<string, Set<Promise<void>>>();
const savingLocalIds = new Set<string>();

/** Runs one comment save and tracks it until it settles. `run` must not throw. */
export function trackThreadCommentSave(sessionId: string, localId: string, run: () => Promise<void>): Promise<void> {
  savingLocalIds.add(localId);
  const save = run().finally(() => {
    savingLocalIds.delete(localId);
    const set = savesInFlight.get(sessionId);
    set?.delete(save);
    if (set && !set.size) savesInFlight.delete(sessionId);
  });
  const set = savesInFlight.get(sessionId) ?? new Set<Promise<void>>();
  set.add(save);
  savesInFlight.set(sessionId, set);
  return save;
}

function trackSessionMutation(sessionId: string, promise: Promise<void>): Promise<void> {
  const tracked = promise.finally(() => {
    const set = savesInFlight.get(sessionId);
    set?.delete(tracked);
    if (set && !set.size) savesInFlight.delete(sessionId);
  });
  const set = savesInFlight.get(sessionId) ?? new Set<Promise<void>>();
  set.add(tracked);
  savesInFlight.set(sessionId, set);
  return tracked;
}

/** Whether a comment save in this chat is still waiting on its host. Cheap: a send checks it before waiting. */
export function threadCommentSavesInFlight(sessionId: string): boolean {
  return Boolean(savesInFlight.get(sessionId)?.size);
}

/**
 * Client ids of comments a discard is deleting from the host, per chat, until
 * that delete answers. The comment is gone from the list, but its host copy
 * may not be yet, so a send keeps excluding it.
 */
const discardingClientIds = new Map<string, Set<string>>();

function hostMutationKey(sessionId: string, commentId: string): string {
  return `${sessionId}\0${commentId}`;
}

function clearRetryTimer(sessionId: string): void {
  const existing = retryTimersBySession.get(sessionId);
  if (existing != null) {
    clearTimeout(existing);
    retryTimersBySession.delete(sessionId);
  }
}

function hasPendingRetryWork(sessionId: string): boolean {
  for (const comment of localBySession.get(sessionId) ?? EMPTY) {
    if (!failedLocal.has(comment.id) && !savingLocalIds.has(comment.id)) return true;
  }
  const hostChanges = pendingHostChangesBySession.get(sessionId);
  if (hostChanges?.size) {
    for (const commentId of hostChanges.keys()) {
      if (!hostMutationWorkers.has(hostMutationKey(sessionId, commentId))) return true;
    }
  }
  if ((pendingDeleteClientIdsBySession.get(sessionId)?.size ?? 0) > 0 && !pendingDeleteWorkers.has(sessionId)) {
    return true;
  }
  return false;
}

function schedulePendingSyncRetry(sessionId: string, pin: OpenProjectBinding | null | undefined): void {
  if (pin !== undefined) latestPinBySession.set(sessionId, pin);
  const targetPin = latestPinBySession.get(sessionId);
  if (!targetPin || isSavedChatPin(targetPin)) return;
  if (retryTimersBySession.has(sessionId)) return;
  if (!hasPendingRetryWork(sessionId)) return;
  const attempt = retryAttemptBySession.get(sessionId) ?? 0;
  retryAttemptBySession.set(sessionId, attempt + 1);
  const delay = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)]!;
  const timer = setTimeout(() => {
    retryTimersBySession.delete(sessionId);
    const activePin = latestPinBySession.get(sessionId);
    if (!activePin || isSavedChatPin(activePin)) return;
    if (!hasPendingRetryWork(sessionId)) return;
    void flushPendingThreadCommentSync(sessionId, activePin);
  }, delay);
  retryTimersBySession.set(sessionId, timer);
}

/**
 * Deletes a host comment copy whose local optimistic comment was deleted while
 * its `create` was already in flight.
 */
async function deleteHostCommentCopy(
  sessionId: string,
  hostCommentId: string,
  clientId: string | undefined,
  pin: OpenProjectBinding | null | undefined,
): Promise<void> {
  const api = threadCommentsApi();
  if (!api || !pin || isSavedChatPin(pin)) return;
  try {
    await withChatPin(pin, (chatPin) => api.delete({ sessionId, commentId: hostCommentId }, chatPin));
    if (clientId) {
      const set = pendingDeleteClientIdsBySession.get(sessionId);
      set?.delete(clientId);
      if (set && !set.size) pendingDeleteClientIdsBySession.delete(sessionId);
      persistPendingSync();
    }
    const host = bySession.get(sessionId);
    if (host?.some((comment) => comment.id === hostCommentId)) {
      updateThreadComments(sessionId, host.filter((comment) => comment.id !== hostCommentId));
    }
  } catch (error) {
    if (commentGone(error)) {
      if (clientId) {
        const set = pendingDeleteClientIdsBySession.get(sessionId);
        set?.delete(clientId);
        if (set && !set.size) pendingDeleteClientIdsBySession.delete(sessionId);
        persistPendingSync();
      }
      return;
    }
    if (isTransientCommentSyncError(error)) {
      schedulePendingSyncRetry(sessionId, pin);
    }
  }
}

async function runPendingClientIdDeletes(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): Promise<void> {
  if (!pin || isSavedChatPin(pin)) return;
  const existing = pendingDeleteWorkers.get(sessionId);
  if (existing) return existing;
  const api = threadCommentsApi();
  const pending = pendingDeleteClientIdsBySession.get(sessionId);
  if (!api || !pending?.size) return;
  const run = trackSessionMutation(sessionId, (async () => {
    try {
      const targetIds = new Set(pending);
      const list = await withChatPin(pin, (chatPin) => api.list({ sessionId }, chatPin));
      if (!Array.isArray(list)) return;
      const matches = list.filter((comment) => comment.clientId != null && targetIds.has(comment.clientId));
      for (const copy of matches) {
        try {
          await withChatPin(pin, (chatPin) => api.delete({ sessionId, commentId: copy.id }, chatPin));
          if (copy.clientId) pending.delete(copy.clientId);
        } catch (error) {
          if (commentGone(error)) {
            if (copy.clientId) pending.delete(copy.clientId);
          } else {
            throw error;
          }
        }
      }
      // Any target client id absent from an authoritative list is gone (never landed or already removed).
      const stillPresent = new Set(matches.map((comment) => comment.clientId).filter(Boolean));
      for (const id of targetIds) {
        if (!stillPresent.has(id)) pending.delete(id);
      }
      if (!pending.size) pendingDeleteClientIdsBySession.delete(sessionId);
      persistPendingSync();
      if (matches.length) {
        const deletedIds = new Set(matches.map((comment) => comment.id));
        setThreadComments(sessionId, list.filter((comment) => !deletedIds.has(comment.id)));
      }
    } catch (error) {
      if (isTransientCommentSyncError(error)) {
        schedulePendingSyncRetry(sessionId, pin);
      }
    } finally {
      pendingDeleteWorkers.delete(sessionId);
    }
  })());
  pendingDeleteWorkers.set(sessionId, run);
  return run;
}

async function runLocalCreateWorker(
  sessionId: string,
  localId: string,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string,
): Promise<void> {
  const api = threadCommentsApi();
  if (!api || !pin || isSavedChatPin(pin)) return;
  if (savingLocalIds.has(localId)) return;
  const initialLocal = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === localId);
  if (!initialLocal || failedLocal.has(localId)) return;
  latestPinBySession.set(sessionId, pin);
  const wasRetrying = retryingLocal.has(localId);
  if (initialLocal.clientId) attemptedLocalClientIds.add(initialLocal.clientId);
  persistPendingSync();

  await trackThreadCommentSave(sessionId, localId, async () => {
    try {
      const currentBeforeSend = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === localId);
      if (!currentBeforeSend) return;
      // Only check `list` before retrying on older hosts that don't echo `clientId`.
      // Modern hosts deduplicate `create` directly by `(sessionId, clientId, author)` in 1 RTT.
      if (wasRetrying && !hostKeepsClientIds.has(sessionId)) {
        const known = knownHostIdsByLocal.get(localId) ?? null;
        if (known) {
          const list = await withChatPin(pin, (chatPin) => api.list({ sessionId }, chatPin));
          if (Array.isArray(list)) {
            const landed = hostCopyOf(sessionId, currentBeforeSend, list, known);
            setThreadComments(sessionId, list);
            if (landed) {
              settleLocal(sessionId, currentBeforeSend)(landed);
              retryAttemptBySession.delete(sessionId);
              return;
            }
          }
        }
      }
      const saved = await withChatPin(pin, (chatPin) => api.create(createArgsFor(sessionId, currentBeforeSend), chatPin));
      retryAttemptBySession.delete(sessionId);
      if (saved?.clientId) hostKeepsClientIds.add(sessionId);
      const stillPresent = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === localId);
      if (!stillPresent) {
        // User deleted the optimistic comment while `create` was in flight: clean up the host copy.
        if (saved?.id) {
          await deleteHostCommentCopy(sessionId, saved.id, currentBeforeSend.clientId, pin);
        }
        return;
      }
      if (saved?.id) {
        recordSettledLocalId(localId, saved.id);
        claimHostId(saved.id);
        // If user edited or toggled while `create` was in flight, carry the latest local fields onto `saved.id` immediately.
        if (stillPresent.body !== saved.body || stillPresent.includeInNextSend !== saved.includeInNextSend) {
          localDirtyById.set(localId, {
            ...(stillPresent.body !== saved.body ? { body: stillPresent.body } : {}),
            ...(stillPresent.includeInNextSend !== saved.includeInNextSend ? { includeInNextSend: stillPresent.includeInNextSend } : {}),
          });
          carryOverDirtyLocalToHost(sessionId, stillPresent, saved, pin, describeError);
        }
      }
      dropLocal(sessionId, localId);
      persistPendingSync();
      const host = bySession.get(sessionId) ?? EMPTY;
      if (saved && !host.some((comment) => comment.id === saved.id)) {
        updateThreadComments(sessionId, [...host, saved]);
        return;
      }
      publish(sessionId);
    } catch (error) {
      const stillPresent = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === localId);
      if (!stillPresent) return;
      if (commentGone(error)) {
        // Already sent or deleted on host: drop quietly and converge.
        dropLocal(sessionId, localId);
        if (stillPresent.clientId) {
          pendingDeleteClientIdsBySession.get(sessionId)?.delete(stillPresent.clientId);
        }
        persistPendingSync();
        publish(sessionId);
        void refreshThreadComments(sessionId, pin);
        return;
      }
      const host = bySession.get(sessionId) ?? EMPTY;
      const known = knownHostIdsByLocal.get(localId) ?? null;
      const alreadyLanded = hostCopyOf(sessionId, stillPresent, host, known);
      if (alreadyLanded) {
        settleLocal(sessionId, stillPresent)(alreadyLanded);
        return;
      }
      if (isTransientCommentSyncError(error)) {
        // Keep optimistic comment visible & usable, persist across reload, and retry with backoff.
        retryingLocal.add(localId);
        persistPendingSync();
        publish(sessionId);
        schedulePendingSyncRetry(sessionId, pin);
        return;
      }
      settleLocal(sessionId, stillPresent)(null, describeError(error));
    }
  });
}

/**
 * Instant optimistic create for awake chats (including weak/slow links).
 * Never blocks on a pre-read `list` RTT, survives transient link drops via
 * exponential-backoff retry + localStorage outbox, and preserves edits/toggles/
 * deletes made while `create` is still in flight.
 */
export function saveLocalThreadComment(
  sessionId: string,
  fields: Omit<ChatThreadComment, "id" | "sessionId" | "includeInNextSend" | "createdAt" | "updatedAt" | "clientId">,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string = defaultDescribeError,
): Promise<void> {
  const settle = addLocalThreadComment(sessionId, fields);
  return runLocalCreateWorker(sessionId, settle.localId, pin, describeError);
}

/**
 * Coalesced per-comment worker for edits, toggles, and deletes on host comments.
 * At most one RPC is in flight per `(sessionId, commentId)`; rapid clicks are
 * coalesced so the latest state always reaches the host without snapping back.
 */
function runHostMutationWorker(
  sessionId: string,
  commentId: string,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string,
  onPermanentError?: (message: string) => void,
): Promise<void> {
  const key = hostMutationKey(sessionId, commentId);
  const existing = hostMutationWorkers.get(key);
  if (existing) return existing;
  const api = threadCommentsApi();
  if (!api || !pin || isSavedChatPin(pin)) return Promise.resolve();
  latestPinBySession.set(sessionId, pin);

  const worker = trackSessionMutation(sessionId, (async () => {
    try {
      while (true) {
        const map = pendingHostChangesBySession.get(sessionId);
        const current = map?.get(commentId);
        if (!current) break;
        const sentVersion = current.version;
        try {
          if (current.deleted) {
            await withChatPin(pin, (chatPin) => api.delete({ sessionId, commentId }, chatPin));
            retryAttemptBySession.delete(sessionId);
            const latest = pendingHostChangesBySession.get(sessionId)?.get(commentId);
            if (!latest || latest.version === sentVersion) {
              pendingHostChangesBySession.get(sessionId)?.delete(commentId);
              if (pendingHostChangesBySession.get(sessionId)?.size === 0) pendingHostChangesBySession.delete(sessionId);
              persistPendingSync();
              const host = bySession.get(sessionId);
              if (host?.some((comment) => comment.id === commentId)) {
                updateThreadComments(sessionId, host.filter((comment) => comment.id !== commentId));
              } else {
                publish(sessionId);
              }
              break;
            }
          } else {
            const saved = await withChatPin(pin, (chatPin) => api.update({
              sessionId,
              commentId,
              ...(current.body !== undefined ? { body: current.body } : {}),
              ...(current.includeInNextSend !== undefined ? { includeInNextSend: current.includeInNextSend } : {}),
            }, chatPin));
            retryAttemptBySession.delete(sessionId);
            if (saved?.id) {
              const host = bySession.get(sessionId) ?? EMPTY;
              if (host.some((comment) => comment.id === saved.id)) {
                bySession.set(sessionId, host.map((comment) => (comment.id === saved.id ? saved : comment)));
              }
            }
            const latest = pendingHostChangesBySession.get(sessionId)?.get(commentId);
            if (!latest || latest.version === sentVersion) {
              pendingHostChangesBySession.get(sessionId)?.delete(commentId);
              if (pendingHostChangesBySession.get(sessionId)?.size === 0) pendingHostChangesBySession.delete(sessionId);
              persistPendingSync();
              publish(sessionId);
              break;
            }
          }
        } catch (error) {
          if (commentGone(error)) {
            // Comment is already gone on host (sent or deleted elsewhere).
            pendingHostChangesBySession.get(sessionId)?.delete(commentId);
            if (pendingHostChangesBySession.get(sessionId)?.size === 0) pendingHostChangesBySession.delete(sessionId);
            persistPendingSync();
            const host = bySession.get(sessionId);
            if (host?.some((comment) => comment.id === commentId)) {
              updateThreadComments(sessionId, host.filter((comment) => comment.id !== commentId));
            } else {
              publish(sessionId);
            }
            break;
          }
          if (isTransientCommentSyncError(error)) {
            // Keep optimistic edit/toggle/delete in place, persist, and retry on backoff/reconnect.
            const latest = pendingHostChangesBySession.get(sessionId)?.get(commentId);
            if (latest) {
              latest.retrying = true;
              persistPendingSync();
              publish(sessionId);
              schedulePendingSyncRetry(sessionId, pin);
            }
            break;
          }
          // Permanent host rejection: only revert if no newer local change superseded this version.
          const latest = pendingHostChangesBySession.get(sessionId)?.get(commentId);
          if (!latest || latest.version === sentVersion) {
            pendingHostChangesBySession.get(sessionId)?.delete(commentId);
            if (pendingHostChangesBySession.get(sessionId)?.size === 0) pendingHostChangesBySession.delete(sessionId);
            persistPendingSync();
            publish(sessionId);
            onPermanentError?.(describeError(error));
            void refreshThreadComments(sessionId, pin);
            break;
          }
        }
      }
    } finally {
      hostMutationWorkers.delete(key);
    }
  })());

  hostMutationWorkers.set(key, worker);
  return worker;
}

/**
 * Optimistically edits or toggles ANY comment (both still-saving `local:<clientId>`
 * comments and confirmed host comments). Always reflects at 0ms, coalesces rapid
 * changes, never snaps back on out-of-order events or transient link drops.
 */
export function updateThreadCommentOptimistic(
  sessionId: string,
  commentId: string,
  patch: { body?: string; includeInNextSend?: boolean },
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string = defaultDescribeError,
  onPermanentError?: (message: string) => void,
): { ok: boolean; error?: string; promise?: Promise<void> } {
  ensurePendingSyncHydrated();
  const targetId = resolveSettledThreadCommentId(commentId);
  let cleanBody: string | undefined;
  if (patch.body !== undefined) {
    cleanBody = cleanThreadCommentBody(patch.body);
    if (!cleanBody) return { ok: false, error: "A comment cannot be empty. Delete it instead." };
  }

  if (isLocalThreadComment(targetId)) {
    const locals = localBySession.get(sessionId) ?? EMPTY;
    const index = locals.findIndex((comment) => comment.id === targetId);
    if (index < 0) return { ok: false, error: THREAD_COMMENT_MISSING_MESSAGE };
    const previous = locals[index]!;
    const next: ChatThreadComment = {
      ...previous,
      ...(cleanBody !== undefined ? { body: cleanBody } : {}),
      ...(typeof patch.includeInNextSend === "boolean" ? { includeInNextSend: patch.includeInNextSend } : {}),
      updatedAt: new Date().toISOString(),
    };
    const updatedLocals = [...locals];
    updatedLocals[index] = next;
    localBySession.set(sessionId, updatedLocals);
    const prevDirty = localDirtyById.get(targetId);
    localDirtyById.set(targetId, {
      ...(cleanBody !== undefined ? { body: cleanBody } : prevDirty?.body !== undefined ? { body: prevDirty.body } : {}),
      ...(typeof patch.includeInNextSend === "boolean"
        ? { includeInNextSend: patch.includeInNextSend }
        : prevDirty?.includeInNextSend !== undefined ? { includeInNextSend: prevDirty.includeInNextSend } : {}),
    });
    persistPendingSync();
    publish(sessionId);
    const promise = !savingLocalIds.has(targetId) && !failedLocal.has(targetId)
      ? runLocalCreateWorker(sessionId, targetId, pin, describeError)
      : undefined;
    return { ok: true, promise };
  }

  const host = (bySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === targetId);
  const map = pendingHostChangesBySession.get(sessionId) ?? new Map<string, PendingHostChange>();
  const previous = map.get(targetId);
  if (!host && !previous) return { ok: false, error: THREAD_COMMENT_MISSING_MESSAGE };
  const prevBody = previous?.body ?? host?.body ?? "";
  const guestTextChanged = host?.author?.kind === "guest" && cleanBody !== undefined && cleanBody !== prevBody;
  const nextInclude = typeof patch.includeInNextSend === "boolean"
    ? patch.includeInNextSend
    : guestTextChanged
      ? false
      : previous?.includeInNextSend;
  const nextBody = cleanBody !== undefined ? cleanBody : previous?.body;
  map.set(targetId, {
    commentId: targetId,
    ...(nextBody !== undefined ? { body: nextBody } : {}),
    ...(nextInclude !== undefined ? { includeInNextSend: nextInclude } : {}),
    version: (previous?.version ?? 0) + 1,
  });
  pendingHostChangesBySession.set(sessionId, map);
  persistPendingSync();
  publish(sessionId);
  const promise = runHostMutationWorker(sessionId, targetId, pin, describeError, onPermanentError);
  return { ok: true, promise };
}

/**
 * Optimistically deletes ANY comment (both still-saving `local:<clientId>`
 * comments and confirmed host comments). Shows gone at 0ms, excludes any
 * already-landed copy from Send, and auto-retries deletion on transient errors.
 */
export function deleteThreadCommentOptimistic(
  sessionId: string,
  commentId: string,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string = defaultDescribeError,
  onPermanentError?: (message: string) => void,
): { ok: boolean; promise?: Promise<void> } {
  ensurePendingSyncHydrated();
  const targetId = resolveSettledThreadCommentId(commentId);

  if (isLocalThreadComment(targetId)) {
    const local = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === targetId);
    if (!local) return { ok: true };
    dropLocal(sessionId, targetId);
    const clientId = local.clientId;
    if (clientId && attemptedLocalClientIds.has(clientId)) {
      const set = pendingDeleteClientIdsBySession.get(sessionId) ?? new Set<string>();
      set.add(clientId);
      pendingDeleteClientIdsBySession.set(sessionId, set);
      persistPendingSync();
      publish(sessionId);
      const promise = runPendingClientIdDeletes(sessionId, pin);
      return { ok: true, promise };
    }
    persistPendingSync();
    publish(sessionId);
    return { ok: true };
  }

  const map = pendingHostChangesBySession.get(sessionId) ?? new Map<string, PendingHostChange>();
  const previous = map.get(targetId);
  map.set(targetId, {
    commentId: targetId,
    deleted: true,
    version: (previous?.version ?? 0) + 1,
  });
  pendingHostChangesBySession.set(sessionId, map);
  persistPendingSync();
  publish(sessionId);
  const promise = runHostMutationWorker(sessionId, targetId, pin, describeError, onPermanentError);
  return { ok: true, promise };
}

/**
 * Immediately kicks off retries for all pending/retrying creates, edits,
 * toggles, and deletes in this chat (called on reconnect, `online`, tab focus,
 * and pre-send). Never wakes a resting DAEX Cloud computer.
 */
export async function flushPendingThreadCommentSync(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string = defaultDescribeError,
): Promise<void> {
  ensurePendingSyncHydrated();
  if (!pin || isSavedChatPin(pin)) return;
  latestPinBySession.set(sessionId, pin);
  clearRetryTimer(sessionId);
  retryAttemptBySession.delete(sessionId);

  const tasks: Promise<void>[] = [];
  for (const local of [...(localBySession.get(sessionId) ?? EMPTY)]) {
    if (failedLocal.has(local.id) || savingLocalIds.has(local.id)) continue;
    tasks.push(runLocalCreateWorker(sessionId, local.id, pin, describeError));
  }
  const hostChanges = pendingHostChangesBySession.get(sessionId);
  if (hostChanges?.size) {
    for (const commentId of [...hostChanges.keys()]) {
      tasks.push(runHostMutationWorker(sessionId, commentId, pin, describeError));
    }
  }
  if (pendingDeleteClientIdsBySession.get(sessionId)?.size) {
    tasks.push(runPendingClientIdDeletes(sessionId, pin));
  }
  if (tasks.length) {
    await Promise.allSettled(tasks);
  }
}

/** True when any comment create/edit/toggle/delete/discard is in flight or waiting to retry. */
export function hasPendingThreadCommentSync(sessionId: string): boolean {
  ensurePendingSyncHydrated();
  if (threadCommentSavesInFlight(sessionId)) return true;
  if ((pendingHostChangesBySession.get(sessionId)?.size ?? 0) > 0) return true;
  if ((pendingDeleteClientIdsBySession.get(sessionId)?.size ?? 0) > 0) return true;
  for (const local of localBySession.get(sessionId) ?? EMPTY) {
    if (!failedLocal.has(local.id)) return true;
  }
  return false;
}

/**
 * Flushes all pending/retrying comment mutations for a send and waits up to
 * `timeoutMs` for every in-flight mutation to settle.
 */
export async function flushThreadCommentsForSend(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  timeoutMs: number,
  describeError: (error: unknown) => string = defaultDescribeError,
): Promise<boolean> {
  ensurePendingSyncHydrated();
  const deadline = Date.now() + timeoutMs;
  const canDial = Boolean(pin && !isSavedChatPin(pin));
  // Up to two passes: if an older in-flight attempt from before the link
  // recovered fails transiently while we wait, run one fresh retry pass
  // immediately before reporting failure to Send.
  for (let pass = 0; pass < 2; pass += 1) {
    if (canDial && hasPendingRetryWork(sessionId)) {
      void flushPendingThreadCommentSync(sessionId, pin, describeError);
    }
    while (threadCommentSavesInFlight(sessionId)) {
      const left = deadline - Date.now();
      if (left <= 0) {
        console.warn("[thread-comments] send-wait-timeout", { sessionId, pending: savesInFlight.get(sessionId)?.size ?? 0 });
        return false;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...(savesInFlight.get(sessionId) ?? [])]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
      ]);
      clearTimeout(timer);
      // If a local create finished and queued a follow-up host update, the loop continues automatically.
    }
    if (!hasPendingThreadCommentSync(sessionId)) return true;
    if (!canDial || !hasPendingRetryWork(sessionId) || Date.now() >= deadline) break;
  }
  return !hasPendingThreadCommentSync(sessionId);
}

/**
 * The client ids a send names in `excludeThreadCommentClientIds`: every
 * comment this client shows as not on the host (still saving, failed, or
 * failed to discard) and every one a discard or delete is still removing.
 */
export function threadCommentClientIdsToExclude(sessionId: string): string[] {
  ensurePendingSyncHydrated();
  const ids = new Set(discardingClientIds.get(sessionId) ?? []);
  const pendingDeletes = pendingDeleteClientIdsBySession.get(sessionId);
  if (pendingDeletes) for (const clientId of pendingDeletes) ids.add(clientId);
  for (const comment of localBySession.get(sessionId) ?? EMPTY) if (comment.clientId) ids.add(comment.clientId);
  // Read after `handOverHeldThreadComments`: what this device still holds then
  // (held back, or deleted here after a hand-over try) never rides the send,
  // even as a copy a lost answer left on the host.
  const held = heldChat(sessionId);
  for (const comment of held.comments) if (comment.clientId) ids.add(comment.clientId);
  for (const clientId of held.gone) ids.add(clientId);
  return [...ids];
}

/**
 * Waits, up to `timeoutMs`, for this chat's comment saves to settle. True when
 * none is left; false when one still runs after the bound.
 */
export async function waitForThreadCommentSaves(sessionId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (threadCommentSavesInFlight(sessionId)) {
    const left = deadline - Date.now();
    if (left <= 0) {
      console.warn("[thread-comments] send-wait-timeout", { sessionId, pending: savesInFlight.get(sessionId)?.size ?? 0 });
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...(savesInFlight.get(sessionId) ?? [])]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
    ]);
    clearTimeout(timer);
  }
  return true;
}

function getEffectiveThreadComments(sessionId: string | null | undefined): ChatThreadComment[] {
  if (!sessionId) return EMPTY;
  ensurePendingSyncHydrated();
  const effective = effectiveBySession.get(sessionId);
  if (effective) return effective;
  if (
    !heldChat(sessionId).comments.length
    && !(localBySession.get(sessionId)?.length)
    && !(pendingHostChangesBySession.get(sessionId)?.size)
  ) {
    return EMPTY;
  }
  rebuild(sessionId);
  return effectiveBySession.get(sessionId) ?? EMPTY;
}

/** Effective comments for an active send (includes comments optimistically hidden while sending). */
export function threadCommentsForActiveSend(sessionId: string): ChatThreadComment[] {
  return getEffectiveThreadComments(sessionId);
}

/**
 * All comments the user intends to go with this send right at Enter: includes
 * host comments, device-held comments, and still-saving / transiently-retrying
 * local comments, excluding only permanently failed comments.
 */
export function threadCommentsIntendedForSend(sessionId: string): ChatThreadComment[] {
  return getThreadComments(sessionId).filter(
    (comment) => comment.includeInNextSend && !failedLocal.has(comment.id),
  );
}

/**
 * True after pre-send flush if any intended non-device-held comment still did
 * not reach the host, or if any pending host edit/toggle/delete is still unsynced.
 * Used to guarantee a send NEVER silently drops comments on a dead link.
 */
export function hasUnsyncedThreadCommentsForSend(
  sessionId: string,
  intended: readonly ChatThreadComment[],
): boolean {
  if ((pendingHostChangesBySession.get(sessionId)?.size ?? 0) > 0) return true;
  if ((pendingDeleteClientIdsBySession.get(sessionId)?.size ?? 0) > 0) return true;
  const remainingLocalIds = new Set((localBySession.get(sessionId) ?? EMPTY).map((comment) => comment.id));
  for (const comment of intended) {
    if (isDeviceHeldThreadComment(comment.id)) continue;
    if (remainingLocalIds.has(comment.id)) return true;
  }
  return false;
}

export type SendingThreadCommentsHandle = {
  /** Drops the sent comments from the local baseline so they never flash back before `session_meta_updated`. */
  commit: () => void;
  /** Brings the comments back if the send failed, cancelled, or was refused. */
  restore: () => void;
};

/**
 * Immediately hides comments that are riding an outgoing send from highlights,
 * margin cards, and the composer badge while the chat imprints the sent review
 * card at 0ms. Matches by both comment id and `clientId` so a comment settling
 * from `local:<clientId>` to its host id mid-flush never flickers back.
 */
export function beginSendingThreadComments(
  sessionId: string,
  comments: readonly ChatThreadComment[],
): SendingThreadCommentsHandle {
  const token = Symbol("sending-thread-comments");
  const ids = new Set<string>();
  const clientIds = new Set<string>();
  for (const comment of comments) {
    ids.add(comment.id);
    const settled = resolveSettledThreadCommentId(comment.id);
    if (settled !== comment.id) ids.add(settled);
    if (comment.clientId) clientIds.add(comment.clientId);
  }
  if (ids.size === 0 && clientIds.size === 0) {
    return { commit: () => {}, restore: () => {} };
  }
  const entry: SendingHideEntry = { token, ids, clientIds };
  const list = sendingHiddenBySession.get(sessionId) ?? [];
  sendingHiddenBySession.set(sessionId, [...list, entry]);
  publish(sessionId);

  let settled = false;
  const release = () => {
    const current = sendingHiddenBySession.get(sessionId);
    if (!current) return;
    const next = current.filter((item) => item.token !== token);
    if (next.length) sendingHiddenBySession.set(sessionId, next);
    else sendingHiddenBySession.delete(sessionId);
  };
  return {
    commit: () => {
      if (settled) return;
      settled = true;
      release();
      const host = bySession.get(sessionId);
      if (host?.length) {
        const remaining = host.filter((comment) => (
          !ids.has(comment.id)
          && !(comment.clientId && clientIds.has(comment.clientId))
        ));
        if (remaining.length !== host.length) {
          bySession.set(sessionId, remaining);
        }
      }
      publish(sessionId);
    },
    restore: () => {
      if (settled) return;
      settled = true;
      release();
      publish(sessionId);
    },
  };
}

/**
 * The comments the host (or device hold for a waking cloud computer) holds for
 * the next send right now: excludes any comment that failed to save or is still
 * unsynced in `localBySession`. Reads effective state so optimistically hidden
 * sending comments are still seen by the active send.
 */
export function threadCommentsReadyToSend(sessionId: string): ChatThreadComment[] {
  return getEffectiveThreadComments(sessionId).filter(
    (comment) => (
      comment.includeInNextSend
      && !failedLocal.has(comment.id)
      && !savingLocalIds.has(comment.id)
      && !isLocalThreadComment(comment.id)
    ),
  );
}

/**
 * How many comments the host holds for the next send right now: like
 * `countCommentsForNextSend`, but a comment still saving/unsynced is left out.
 */
export function countThreadCommentsReadyToSend(sessionId: string): number {
  return threadCommentsReadyToSend(sessionId).length;
}

/**
 * Drops a comment that failed to save. Its first attempt may have landed
 * with the answer lost, so the host's copy (found by its client id) is
 * deleted too, on the chat's own machine. The comment leaves the list at
 * once; a failure brings it back, marked, so Discard can run again. A send
 * made meanwhile waits for it.
 */
export async function discardFailedThreadComment(
  sessionId: string,
  commentId: string,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string,
): Promise<void> {
  const failed = failedLocal.get(commentId);
  const local = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === commentId);
  if (!failed || !local || savingLocalIds.has(commentId)) return;
  const api = threadCommentsApi();
  dropLocal(sessionId, commentId);
  persistPendingSync();
  publish(sessionId);
  if (!api) return;
  const clientId = local.clientId;
  if (clientId) {
    const discarding = discardingClientIds.get(sessionId) ?? new Set<string>();
    discarding.add(clientId);
    discardingClientIds.set(sessionId, discarding);
  }
  await trackThreadCommentSave(sessionId, commentId, async () => {
    try {
      const list = await withChatPin(pin ?? null, (chatPin) => api.list({ sessionId }, chatPin));
      if (!Array.isArray(list)) return;
      const copy = hostCopyOf(sessionId, local, list, failed.knownHostIds);
      setThreadComments(sessionId, copy ? list.filter((comment) => comment.id !== copy.id) : list);
      if (!copy) return;
      claimHostId(copy.id);
      await withChatPin(pin ?? null, (chatPin) => api.delete({ sessionId, commentId: copy.id }, chatPin));
    } catch (error) {
      // Back in the list, marked, so Discard can run again; a send meanwhile
      // still excludes the host's copy (`threadCommentClientIdsToExclude`).
      localBySession.set(sessionId, [...(localBySession.get(sessionId) ?? EMPTY), local]);
      knownHostIdsByLocal.set(commentId, failed.knownHostIds);
      failedLocal.set(commentId, { error: describeError(error), knownHostIds: failed.knownHostIds, discard: true });
      publish(sessionId);
      void refreshThreadComments(sessionId, pin);
    } finally {
      const discarding = clientId ? discardingClientIds.get(sessionId) : undefined;
      discarding?.delete(clientId!);
      if (discarding && !discarding.size) discardingClientIds.delete(sessionId);
    }
  });
}

/**
 * Saves a failed comment again with the same client id: a host that keeps
 * client ids answers a repeat with the comment it already made.
 */
export async function retryFailedThreadComment(
  sessionId: string,
  commentId: string,
  pin: OpenProjectBinding | null | undefined,
  describeError: (error: unknown) => string,
): Promise<void> {
  const failed = failedLocal.get(commentId);
  const local = (localBySession.get(sessionId) ?? EMPTY).find((comment) => comment.id === commentId);
  const api = threadCommentsApi();
  if (!failed || failed.discard || !local || !api || savingLocalIds.has(commentId)) return;
  failedLocal.delete(commentId);
  retryingLocal.add(commentId);
  publish(sessionId);
  await runLocalCreateWorker(sessionId, commentId, pin, describeError);
}

/** Removes a comment at once; the host's next list confirms or restores it. */
export function removeThreadCommentLocally(sessionId: string, commentId: string): void {
  const host = bySession.get(sessionId);
  if (!host?.some((comment) => comment.id === commentId)) return;
  updateThreadComments(sessionId, host.filter((comment) => comment.id !== commentId));
}

/** Applies an edit at once; the host's next list confirms or replaces it. */
export function patchThreadComment(
  sessionId: string,
  commentId: string,
  patch: Partial<Pick<ChatThreadComment, "body" | "includeInNextSend">>,
): void {
  const host = bySession.get(sessionId);
  if (!host?.some((comment) => comment.id === commentId)) return;
  updateThreadComments(sessionId, host.map((comment) => (comment.id === commentId ? { ...comment, ...patch } : comment)));
}

/** A send can consume comments and a cancellation can restore them while the feed is disconnected. */
export async function reconcileThreadComments(sessionId: string, pin: OpenProjectBinding, api: ThreadCommentsApi): Promise<void> {
  const read = { changed: false };
  pendingReads.set(sessionId, read);
  try {
    // A concurrent save can append to a stale list. Ask once more instead
    // of overwriting that save or keeping the old comments alongside it.
    for (let attempt = 0; attempt < 2; attempt++) {
      read.changed = false;
      const list = await api.list({ sessionId }, pin);
      if (pendingReads.get(sessionId) !== read) return;
      if (!read.changed) {
        if (Array.isArray(list)) setThreadComments(sessionId, list);
        return;
      }
      if (!bySession.get(sessionId)?.length) return;
    }
  } finally {
    if (pendingReads.get(sessionId) === read) pendingReads.delete(sessionId);
  }
}

export async function refreshThreadComments(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  options?: { preferOpenBundle?: boolean },
): Promise<void> {
  const api = threadCommentsApi();
  if (!api || !pin) return;
  try {
    if (options?.preferOpenBundle && pin.kind === "remote") {
      // Register a pending-read sentinel BEFORE yielding/awaiting `openBundle`
      // so any concurrent user edit/create/delete (`read.changed = true`) or
      // live `session_meta_updated` snapshot (`pendingReads.delete`) supersedes
      // the bundled snapshot instead of being overwritten by stale data.
      const read = { changed: false };
      pendingReads.set(sessionId, read);
      let shouldFallbackToReconcile = false;
      try {
        // Yield one microtask so the sibling `loadHistory` effect in this commit
        // starts `chat.openBundle` and registers its pending threadComments seed
        // before we decide whether to send a standalone `listThreadComments` RPC.
        await Promise.resolve();
        if (pendingReads.get(sessionId) !== read) return;
        const seeded = await consumePendingOpenBundleThreadComments(sessionId, pin);
        if (pendingReads.get(sessionId) !== read) return;
        if (seeded.hit) {
          if (!read.changed) {
            setThreadComments(sessionId, seeded.comments);
            return;
          }
          if (!bySession.get(sessionId)?.length) return;
        }
        shouldFallbackToReconcile = true;
      } finally {
        if (pendingReads.get(sessionId) === read) pendingReads.delete(sessionId);
      }
      if (!shouldFallbackToReconcile) return;
    }
    await reconcileThreadComments(sessionId, pin, api);
  } catch {
    // An older or offline host may have no comment actions. Keep the last list.
  }
}

function getThreadComments(sessionId: string | null | undefined): ChatThreadComment[] {
  if (!sessionId) return EMPTY;
  ensurePendingSyncHydrated();
  const visible = visibleBySession.get(sessionId);
  if (visible) return visible;
  // After a reload, what this device holds (or is retrying) shows before the host's list arrives.
  if (
    !heldChat(sessionId).comments.length
    && !(localBySession.get(sessionId)?.length)
    && !(pendingHostChangesBySession.get(sessionId)?.size)
  ) {
    return EMPTY;
  }
  rebuild(sessionId);
  return visibleBySession.get(sessionId) ?? EMPTY;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The API, when this client has it (an older preload or a mock may not). */
export function threadCommentsApi() {
  return typeof window === "undefined" ? undefined : window.ade?.agentChat?.threadComments;
}

/**
 * Subscribes to one chat's comments and loads them when the chat opens.
 * Automatically flushes pending comment mutations and reconciles on reconnect,
 * network recovery (`online`), and tab resume (`visibilitychange`).
 * Pass a null session to opt out (subagent views, drafts).
 */
export function useThreadComments(
  sessionId: string | null | undefined,
  pin: OpenProjectBinding | null | undefined,
  connectionMark: string,
  turnActive: boolean,
): ChatThreadComment[] {
  const comments = useSyncExternalStore(subscribe, () => getThreadComments(sessionId), () => EMPTY);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const previous = useRef<{ sessionId: typeof sessionId; pinKey: string | null; connectionMark: string; turnActive: boolean } | null>(null);
  useEffect(() => {
    const last = previous.current;
    previous.current = { sessionId, pinKey, connectionMark, turnActive };
    if (!sessionId || !pinRef.current) return;
    latestPinBySession.set(sessionId, pinRef.current);
    // Re-open on a new connection, even if the machine has the same pin.
    // A lost send acknowledgement can leave no live update or reply at all.
    const reopened = !last || last.sessionId !== sessionId || last.pinKey !== pinKey;
    const reconnected = connectionMark && last?.connectionMark !== connectionMark;
    const finishedWithComments = last?.turnActive && !turnActive && pinRef.current.kind === "remote" && bySession.get(sessionId)?.length;
    if (reopened || reconnected) {
      if (hasPendingThreadCommentSync(sessionId) && !isSavedChatPin(pinRef.current)) {
        void flushPendingThreadCommentSync(sessionId, pinRef.current);
      }
      void refreshThreadComments(sessionId, pinRef.current, { preferOpenBundle: true });
    } else if (finishedWithComments) {
      void refreshThreadComments(sessionId, pinRef.current, { preferOpenBundle: false });
    }
  }, [connectionMark, pinKey, sessionId, turnActive]);

  // Recover quickly from flaky Wi-Fi/cellular drops or sleeping browser tabs.
  useEffect(() => {
    if (!sessionId || typeof window === "undefined") return undefined;
    const recover = () => {
      const currentPin = pinRef.current;
      if (!currentPin || isSavedChatPin(currentPin)) return;
      if (hasPendingThreadCommentSync(sessionId)) {
        void flushPendingThreadCommentSync(sessionId, currentPin);
      }
      if (currentPin.kind === "remote") {
        void refreshThreadComments(sessionId, currentPin);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") recover();
    };
    window.addEventListener("online", recover);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("online", recover);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [sessionId]);

  return comments;
}

// ── Handing over what this device holds (`threadCommentsHeldOnDevice.ts`) ──

/** The comments as this device shows them now, read past the last render (a send reads them after its hand-over). */
export function currentThreadComments(sessionId: string): ChatThreadComment[] {
  return getThreadComments(sessionId);
}

type ThreadCommentsApi = NonNullable<ReturnType<typeof threadCommentsApi>>;

/**
 * Runs one of a hand-over's writes on the machine the send goes to: for a
 * chat whose ADE Cloud computer rests, that computer reached the way the send
 * reaches it (`ChatSendReach`); for any other chat, the chat's pin as it is.
 */
export type ThreadCommentSendReach = <T>(write: (pin: OpenProjectBinding) => Promise<T>) => Promise<T>;

/**
 * Applies the changes kept here to the host's comments. The first write runs
 * through `reach` to wake a resting cloud computer once; any remaining changes
 * for distinct comments run in parallel to avoid N sequential RTTs on slow links.
 */
async function applyHeldChanges(
  sessionId: string,
  api: ThreadCommentsApi,
  reach: ThreadCommentSendReach,
): Promise<void> {
  const applyOne = async (change: ReturnType<typeof heldChat>["changes"][number]): Promise<void> => {
    try {
      if (change.deleted) {
        await reach((callPin) => api.delete({ sessionId, commentId: change.commentId }, callPin));
        const host = bySession.get(sessionId) ?? EMPTY;
        if (host.some((comment) => comment.id === change.commentId)) {
          updateThreadComments(sessionId, host.filter((comment) => comment.id !== change.commentId));
        }
      } else {
        const saved = await reach((callPin) => api.update({
          sessionId,
          commentId: change.commentId,
          ...(change.body !== undefined ? { body: change.body } : {}),
          ...(change.includeInNextSend !== undefined ? { includeInNextSend: change.includeInNextSend } : {}),
        }, callPin));
        const host = bySession.get(sessionId) ?? EMPTY;
        if (saved?.id && host.some((comment) => comment.id === saved.id)) {
          updateThreadComments(sessionId, host.map((comment) => (comment.id === saved.id ? saved : comment)));
        }
      }
    } catch (error) {
      if (!commentGone(error)) throw error;
    }
    // Applied, unless it changed again while the call was out.
    dropAppliedHeldChange(sessionId, change);
  };

  // A change made while a call was out goes in the next pass.
  for (let pass = 0; pass < 3; pass += 1) {
    const pending = heldChat(sessionId).changes;
    if (!pending.length) return;
    // First change wakes/resolves `reach` once; remaining distinct comments run in parallel.
    await applyOne(pending[0]!);
    if (pending.length > 1) {
      await Promise.all(pending.slice(1).map((change) => applyOne(change)));
    }
  }
}

/**
 * Hands the comments this device holds for the next send to the chat's
 * computer, in the order they were written, right before the send goes (the
 * send wakes the computer anyway).
 */
export async function handOverHeldThreadComments(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  api: ThreadCommentsApi | null | undefined,
  reach: ThreadCommentSendReach,
): Promise<void> {
  if (!threadCommentsHeldOnDevice(sessionId)) return;
  if (!api) throw new Error(`This version of ${BRAND.NAME} can't hand your comments to the chat's computer.`);
  await applyHeldChanges(sessionId, api, reach);
  for (const planned of heldChat(sessionId).comments.filter((comment) => comment.includeInNextSend)) {
    // Edited, held back or deleted while an earlier one was out: the latest word counts.
    const held = heldComment(sessionId, planned.id);
    const clientId = held?.clientId;
    if (!held || !clientId || !held.includeInNextSend) continue;
    markHeldCommentTried(sessionId, clientId);
    let saved: ChatThreadComment | null;
    try {
      let attemptedCreate = false;
      const existingHostIds = new Set((bySession.get(sessionId) ?? EMPTY).map((comment) => comment.id));
      saved = await reach(async (callPin) => {
        // After a lost create answer on an older host without `threadCommentClientDedupe`,
        // check whether the comment already landed before issuing a second create.
        if (attemptedCreate) {
          const existingList = await api.list({ sessionId }, callPin);
          const existing = Array.isArray(existingList)
            ? existingList.find((comment) =>
                (comment.clientId && comment.clientId === clientId)
                || (
                  !comment.clientId
                  && !existingHostIds.has(comment.id)
                  && comment.messageKey === held.messageKey
                  && comment.body === held.body
                  && JSON.stringify(comment.anchor) === JSON.stringify(held.anchor)
                ))
            : null;
          if (existing) return existing;
        }
        attemptedCreate = true;
        return api.create(createArgsFor(sessionId, held), callPin);
      });
      // An edit made while a call was out, or an older copy, wins over nothing: the host copy follows this device's.
      for (let pass = 0; pass < 3 && saved; pass += 1) {
        const latest = heldComment(sessionId, held.id);
        // Deleted here meanwhile: it is in `gone`, and its copy goes below.
        if (!latest) {
          saved = null;
          break;
        }
        if (saved.body === latest.body && saved.includeInNextSend === latest.includeInNextSend) break;
        const hostId: string = saved.id;
        saved = await reach((callPin): Promise<ChatThreadComment> => api.update({
          sessionId,
          commentId: hostId,
          body: latest.body,
          includeInNextSend: latest.includeInNextSend,
        }, callPin));
      }
    } catch (error) {
      // A send already took this comment (its earlier hand-over landed): it left once, and never goes twice.
      if (!errorText(error).includes(THREAD_COMMENT_GONE_MESSAGE)) throw error;
      saved = null;
    }
    dropHeldComment(sessionId, held.id);
    const host = bySession.get(sessionId) ?? EMPTY;
    if (saved && !host.some((comment) => comment.id === saved!.id)) updateThreadComments(sessionId, [...host, saved]);
  }
  // Apply any host-comment edits or deletes made while held creates were in flight.
  await applyHeldChanges(sessionId, api, reach);
  await deleteGoneHostCopies(sessionId, pin, api, reach);
}

async function deleteGoneHostCopies(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
  api: ThreadCommentsApi,
  reach: ThreadCommentSendReach,
): Promise<void> {
  const gone = new Set(heldChat(sessionId).gone);
  if (!gone.size) return;
  try {
    const list = await withChatPin(pin ?? null, (chatPin) => api.list({ sessionId }, chatPin));
    if (!Array.isArray(list)) return;
    const toDelete = list.filter((copy) => copy.clientId && gone.has(copy.clientId));
    if (toDelete.length) {
      await Promise.all(toDelete.map((copy) => reach((callPin) => api.delete({ sessionId, commentId: copy.id }, callPin))));
    }
    forgetGoneHeldCopies(sessionId, gone);
  } catch (error) {
    // The send names these copies in its exclusion list, so none rides it; the next hand-over tries again.
    console.warn("[thread-comments] held-gone-cleanup-failed", { sessionId, error: errorText(error) });
  }
}

/**
 * The lane-sharing guest comments the owner ticked: a send names each one with
 * the body revision shown here (`includeGuestComments`).
 */
export function guestCommentsForNextSend(comments: readonly ChatThreadComment[]): ChatThreadCommentSelection[] {
  return comments
    .filter((comment) => comment.includeInNextSend && comment.author?.kind === "guest")
    .map((comment) => ({ id: comment.id, revision: threadCommentRevision(comment) }));
}

/** How many comments go with the next send. One that failed permanently never does. */
export function countCommentsForNextSend(comments: readonly ChatThreadComment[]): number {
  let count = 0;
  for (const comment of comments) if (comment.includeInNextSend && !failedLocal.has(comment.id)) count += 1;
  return count;
}

/** How many comments failed permanently to save (the composer's comments button marks them). */
export function countFailedThreadComments(comments: readonly ChatThreadComment[]): number {
  let count = 0;
  for (const comment of comments) if (failedLocal.has(comment.id)) count += 1;
  return count;
}

/** Asks the open thread to scroll to a comment and open it. */
export const THREAD_COMMENT_FOCUS_EVENT = "ade:thread-comment-focus";

export function requestThreadCommentFocus(comment: ChatThreadComment): void {
  window.dispatchEvent(new CustomEvent(THREAD_COMMENT_FOCUS_EVENT, { detail: { sessionId: comment.sessionId, commentId: comment.id } }));
}

/**
 * Text typed into a comment box that closed without saving because the user
 * left (another chat, project or tab). Opening a comment on the same text in
 * the same chat brings it back. In memory only, and capped.
 */
type UnsavedDraftTarget = { sessionId: string; messageKey: string; anchor: ChatThreadCommentAnchor };

const unsavedDraftBodies = new Map<string, string>();
const MAX_UNSAVED_DRAFTS = 50;

/** Identifies the text a comment box is open on; also a stable React key for the box. */
export function unsavedDraftKey(target: UnsavedDraftTarget): string {
  return JSON.stringify([target.sessionId, target.messageKey, target.anchor]);
}

export function keepUnsavedDraftBody(target: UnsavedDraftTarget, body: string): void {
  const key = unsavedDraftKey(target);
  unsavedDraftBodies.delete(key);
  if (!body.trim()) return;
  unsavedDraftBodies.set(key, body);
  // A Map iterates oldest first: drop from the front.
  for (const stale of unsavedDraftBodies.keys()) {
    if (unsavedDraftBodies.size <= MAX_UNSAVED_DRAFTS) break;
    unsavedDraftBodies.delete(stale);
  }
}

export function readUnsavedDraftBody(target: UnsavedDraftTarget): string | undefined {
  return unsavedDraftBodies.get(unsavedDraftKey(target));
}

export function discardUnsavedDraftBody(target: UnsavedDraftTarget): void {
  unsavedDraftBodies.delete(unsavedDraftKey(target));
}

/** Clears in-memory and stored comment state for a session (for tests). */
export function resetThreadCommentsSessionForTests(sessionId: string): void {
  clearRetryTimer(sessionId);
  retryAttemptBySession.delete(sessionId);
  latestPinBySession.delete(sessionId);
  bySession.delete(sessionId);
  for (const local of localBySession.get(sessionId) ?? EMPTY) {
    failedLocal.delete(local.id);
    retryingLocal.delete(local.id);
    knownHostIdsByLocal.delete(local.id);
    localDirtyById.delete(local.id);
    if (local.clientId) attemptedLocalClientIds.delete(local.clientId);
  }
  localBySession.delete(sessionId);
  pendingHostChangesBySession.delete(sessionId);
  pendingDeleteClientIdsBySession.delete(sessionId);
  sendingHiddenBySession.delete(sessionId);
  effectiveBySession.delete(sessionId);
  visibleBySession.delete(sessionId);
  pendingReads.delete(sessionId);
  hostKeepsClientIds.delete(sessionId);
  persistPendingSync();
  notify();
}

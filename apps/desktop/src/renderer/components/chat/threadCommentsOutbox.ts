import {
  LOCAL_THREAD_COMMENT_ID_PREFIX,
  MAX_THREAD_COMMENTS_PER_SESSION,
  type ChatThreadComment,
} from "../../../shared/threadComments";
import { normalizeStoredComment, storedChanges, storedClientIds, type HeldChange } from "./threadCommentsHeldOnDevice";

/*
 * Comment work the chat's host has not confirmed yet: new comments, changes
 * and deletes. Saved (localStorage) the moment it is made, so a reload or a
 * crash loses none of it, and shared by every window of this app.
 *
 * Storage is the truth: each write reads it first and changes one chat's
 * entry, so two windows never overwrite each other, and what one window
 * finished is gone from the other (the `storage` event). This module only
 * keeps the data; `threadCommentsSync.ts` sends it.
 */
const STORAGE_KEY = "ade.threadComments.pendingSync.v1";
/** An entry no window touched for this long is dropped: its chat is long gone. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_KNOWN_HOST_IDS = 200;

/** A comment made here that the host has not confirmed. */
export type OutboxComment = {
  /** `id` is `local:<clientId>`. */
  comment: ChatThreadComment;
  /**
   * Host ids there before the first try. Only an older host, which drops
   * `clientId`, needs them to tell this comment's copy from one with the same
   * words. Null: the list had not loaded, so no copy is matched by content.
   */
  knownHostIds: string[] | null;
  /** A create was sent, so a copy may be on the host. */
  attempted: boolean;
  /** Changed since the create was sent: the host's copy still has to follow. */
  bodyEdited: boolean;
  tickEdited: boolean;
  /** The host refused it (`discard`: a Discard could not reach the host). It waits for the person. */
  failure: { error: string; discard: boolean } | null;
};

type OutboxChat = {
  comments: OutboxComment[];
  /** Changes to comments the host has, one per comment. */
  changes: HeldChange[];
  /** Client ids of comments deleted here after a create was sent: their host copy goes too. */
  deletedClientIds: string[];
};

const EMPTY_CHAT: OutboxChat = { comments: [], changes: [], deletedClientIds: [] };

type StoredChat = OutboxChat & { at: number };

let chats = new Map<string, StoredChat>();
let lastRaw: string | null = null;
/** Storage refused the last write (blocked or full): this page's memory is all there is. */
let memoryOnly = false;
let listening = false;

const listeners = new Set<(sessionIds: Iterable<string>) => void>();

/** Calls `listener` with the chats whose unconfirmed work changed, here or in another window. */
export function subscribeOutbox(listener: (sessionIds: Iterable<string>) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(sessionIds: Iterable<string>): void {
  for (const listener of listeners) listener(sessionIds);
}

function normalizeOutboxComment(raw: unknown, sessionId: string): OutboxComment | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const comment = normalizeStoredComment(value.comment, sessionId, LOCAL_THREAD_COMMENT_ID_PREFIX);
  if (!comment) return null;
  const failure = value.failure as { error?: unknown; discard?: unknown } | null | undefined;
  return {
    comment,
    knownHostIds: Array.isArray(value.knownHostIds)
      ? value.knownHostIds.filter((id): id is string => typeof id === "string").slice(0, MAX_KNOWN_HOST_IDS)
      : null,
    attempted: value.attempted !== false,
    bodyEdited: value.bodyEdited === true,
    tickEdited: value.tickEdited === true,
    failure: failure && typeof failure.error === "string" ? { error: failure.error, discard: failure.discard === true } : null,
  };
}

function parse(raw: string | null): Map<string, StoredChat> {
  const out = new Map<string, StoredChat>();
  if (!raw) return out;
  const stored: unknown = JSON.parse(raw);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return out;
  for (const [sessionId, entry] of Object.entries(stored as Record<string, unknown>)) {
    if (!sessionId || sessionId.length > 200 || !entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    const at = typeof value.at === "number" ? value.at : 0;
    if (Date.now() - at > MAX_AGE_MS) continue;
    const comments = new Map<string, OutboxComment>();
    for (const item of Array.isArray(value.comments) ? value.comments.slice(-MAX_THREAD_COMMENTS_PER_SESSION) : []) {
      const normalized = normalizeOutboxComment(item, sessionId);
      if (normalized) comments.set(normalized.comment.id, normalized);
    }
    out.set(sessionId, {
      comments: [...comments.values()],
      changes: storedChanges(value.changes),
      deletedClientIds: storedClientIds(value.deletedClientIds),
      at,
    });
  }
  return out;
}

/** The latest stored state. Cheap when nothing changed: the stored text is compared first. */
function latest(): Map<string, StoredChat> {
  if (typeof window === "undefined") return chats;
  if (!listening) {
    listening = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      const before = new Set(chats.keys());
      latest();
      emit(new Set([...before, ...chats.keys()]));
    });
  }
  if (memoryOnly) return chats;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === lastRaw) return chats;
    lastRaw = raw;
    chats = parse(raw);
  } catch (error) {
    // Blocked storage or a torn value: go on with what this page knows.
    console.warn("[thread-comments] outbox-read-failed", { error: error instanceof Error ? error.message : String(error) });
  }
  return chats;
}

export function outboxChat(sessionId: string): OutboxChat {
  return latest().get(sessionId) ?? EMPTY_CHAT;
}

export function outboxComment(sessionId: string, localId: string): OutboxComment | null {
  return outboxChat(sessionId).comments.find((entry) => entry.comment.id === localId) ?? null;
}

export function outboxChange(sessionId: string, commentId: string): HeldChange | undefined {
  return outboxChat(sessionId).changes.find((change) => change.commentId === commentId);
}

/** Changes one chat's entry and saves it. */
export function saveOutbox(sessionId: string, change: (chat: OutboxChat) => Partial<OutboxChat>): void {
  const all = latest();
  const before = all.get(sessionId) ?? EMPTY_CHAT;
  const next = { ...before, ...change(before), at: Date.now() };
  if (next.comments.length || next.changes.length || next.deletedClientIds.length) all.set(sessionId, next);
  else all.delete(sessionId);
  if (typeof window !== "undefined") {
    const raw = all.size ? JSON.stringify(Object.fromEntries(all)) : null;
    try {
      if (raw) window.localStorage.setItem(STORAGE_KEY, raw);
      else window.localStorage.removeItem(STORAGE_KEY);
      lastRaw = raw;
      memoryOnly = false;
    } catch (error) {
      memoryOnly = true;
      console.warn("[thread-comments] outbox-save-failed", { sessionId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  emit([sessionId]);
}

export function patchOutboxComment(sessionId: string, localId: string, patch: Partial<OutboxComment>): void {
  saveOutbox(sessionId, (chat) => ({
    comments: chat.comments.map((entry) => (entry.comment.id === localId ? { ...entry, ...patch } : entry)),
  }));
}

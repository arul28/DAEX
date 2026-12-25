import {
  LOCAL_THREAD_COMMENT_ID_PREFIX,
  isLocalThreadComment,
  type ChatThreadComment,
} from "../../../shared/threadComments";
import { heldChat, subscribeHeld, withHeldChanges } from "./threadCommentsHeldOnDevice";
import { outboxChat, outboxComment, subscribeOutbox } from "./threadCommentsOutbox";

/*
 * What a chat's comment list shows. The host is the source of truth (its last
 * list, from `openBundle`, `list`, `chat_subscribe` and `session_meta_updated`).
 * On top of it go the work the host has not confirmed (`threadCommentsOutbox.ts`)
 * and what waits for a send while the computer rests
 * (`threadCommentsHeldOnDevice.ts`), so a change shows at once and a late host
 * list never snaps it back.
 */
const EMPTY: ChatThreadComment[] = [];

const hostBySession = new Map<string, ChatThreadComment[]>();
/** Sessions that have received at least one full list from the host (`setThreadComments`). */
const hydratedHostSessions = new Set<string>();
/** Everything a chat holds, comments a send is taking included. */
const shownBySession = new Map<string, ChatThreadComment[]>();
/** What the UI draws: the above without the comments a send is taking. */
const visibleBySession = new Map<string, ChatThreadComment[]>();
/** Only the latest list may land, and only if no write overtook it. */
const pendingReads = new Map<string, { changed: boolean; ended: Promise<void> }>();
/** How many full lists from the host have landed, per chat. */
const landedLists = new Map<string, number>();
/** Chats whose list shown is from before their computer slept, until a full one lands. */
const unreadSinceSleep = new Set<string>();
const listeners = new Set<() => void>();

/** The comments each send is taking, by `threadCommentKey`: hidden at Enter, while its bubble shows them. */
const sendingBySession = new Map<string, ReadonlySet<string>[]>();

/** Runs on every new host list, before it shows: what is unconfirmed here settles against it. */
let onHostList: (sessionId: string, comments: ChatThreadComment[]) => void = () => {};
export function settleHostListsWith(settle: typeof onHostList): void {
  onHostList = settle;
}

// ── One comment, before and after the host names it ──

/** Client id by host id, for a host that does not send client ids back. */
const clientIdByHostId = new Map<string, string>();
const MAX_SETTLED_IDS = 500;

export function rememberSettledComment(hostId: string, clientId: string): void {
  clientIdByHostId.delete(hostId);
  clientIdByHostId.set(hostId, clientId);
  for (const oldest of clientIdByHostId.keys()) {
    if (clientIdByHostId.size <= MAX_SETTLED_IDS) break;
    clientIdByHostId.delete(oldest);
  }
}

/** True for a host comment that already settled a comment made here. */
export function hostCommentIsSettled(hostId: string): boolean {
  return clientIdByHostId.has(hostId);
}

/** Names a comment for as long as it is on screen: the same before and after the host saved it. */
export function threadCommentKey(comment: Pick<ChatThreadComment, "id" | "clientId">): string {
  return comment.clientId ?? clientIdByHostId.get(comment.id) ?? comment.id;
}

/** The comment's id now: a `local:` one the host saved meanwhile goes by its host id. */
export function currentThreadCommentId(sessionId: string, commentId: string): string {
  if (!isLocalThreadComment(commentId) || outboxComment(sessionId, commentId)) return commentId;
  const key = commentId.slice(LOCAL_THREAD_COMMENT_ID_PREFIX.length);
  return shownThreadComments(sessionId).find((comment) => threadCommentKey(comment) === key)?.id ?? commentId;
}

// ── Building the lists ──

function rebuild(sessionId: string): void {
  const outbox = outboxChat(sessionId);
  const held = heldChat(sessionId);
  // A copy on the host of a comment still kept here shows once, as the one
  // kept here (its text is the newest), and not at all after it was deleted.
  const shadowed = new Set<string | undefined>([
    ...outbox.comments.map((entry) => entry.comment.clientId),
    ...outbox.deletedClientIds,
    ...held.comments.map((comment) => comment.clientId),
    ...held.gone,
  ]);
  let host = hostBySession.get(sessionId) ?? EMPTY;
  if (shadowed.size) host = host.filter((comment) => !comment.clientId || !shadowed.has(comment.clientId));
  if (outbox.changes.length) host = withHeldChanges(host, outbox.changes);
  if (held.changes.length) host = withHeldChanges(host, held.changes);
  const shown = outbox.comments.length || held.comments.length
    ? [...host, ...held.comments, ...outbox.comments.map((entry) => entry.comment)]
    : host;
  shownBySession.set(sessionId, shown);
  const sending = sendingBySession.get(sessionId);
  visibleBySession.set(sessionId, sending?.length
    ? shown.filter((comment) => !sending.some((batch) => batch.has(threadCommentKey(comment))))
    : shown);
}

export function publishThreadComments(sessionIds: Iterable<string>): void {
  for (const sessionId of sessionIds) rebuild(sessionId);
  for (const listener of listeners) listener();
}

subscribeHeld(publishThreadComments);
subscribeOutbox(publishThreadComments);

export function subscribeThreadComments(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function built(lists: Map<string, ChatThreadComment[]>, sessionId: string): ChatThreadComment[] {
  if (!lists.has(sessionId)) {
    // After a reload, what this device keeps shows before the host's list arrives.
    const outbox = outboxChat(sessionId);
    if (!heldChat(sessionId).comments.length && !outbox.comments.length) return EMPTY;
    rebuild(sessionId);
  }
  return lists.get(sessionId) ?? EMPTY;
}

/** The chat's comments, those a send is taking included. */
export function shownThreadComments(sessionId: string): ChatThreadComment[] {
  return built(shownBySession, sessionId);
}

/** The chat's comments as the UI draws them now. */
export function visibleThreadComments(sessionId: string): ChatThreadComment[] {
  return built(visibleBySession, sessionId);
}

export function hostThreadComments(sessionId: string): ChatThreadComment[] | undefined {
  return hostBySession.get(sessionId);
}

/** The host's list only after a full host list has arrived (`setThreadComments`). */
export function hydratedHostThreadComments(sessionId: string): ChatThreadComment[] | undefined {
  return hydratedHostSessions.has(sessionId) ? hostBySession.get(sessionId) : undefined;
}

// ── The host's list ──

/** A full list from the host. It supersedes any read already in flight. */
export function setThreadComments(sessionId: string, comments: ChatThreadComment[]): void {
  pendingReads.delete(sessionId);
  hydratedHostSessions.add(sessionId);
  landedLists.set(sessionId, (landedLists.get(sessionId) ?? 0) + 1);
  unreadSinceSleep.delete(sessionId);
  hostBySession.set(sessionId, comments);
  onHostList(sessionId, comments);
  publishThreadComments([sessionId]);
}

/** A send wakes the chat's computer: the list shown may miss what changed there since. */
export function markThreadCommentsUnread(sessionId: string): void {
  unreadSinceSleep.add(sessionId);
}

export function threadCommentsUnread(sessionId: string): boolean {
  return unreadSinceSleep.has(sessionId);
}

/** One write's own effect on the host's list; a read in flight asks again. Never runs full-list settlement. */
export function changeHostThreadComments(
  sessionId: string,
  change: (comments: ChatThreadComment[]) => ChatThreadComment[],
): void {
  const comments = change(hostBySession.get(sessionId) ?? EMPTY);
  hostBySession.set(sessionId, comments);
  const pending = pendingReads.get(sessionId);
  if (pending) pending.changed = true;
  publishThreadComments([sessionId]);
}

/** Drops in-memory host state for one session, as a reload does (tests). */
export function clearHostThreadCommentsForTests(sessionId: string): void {
  pendingReads.delete(sessionId);
  hydratedHostSessions.delete(sessionId);
  unreadSinceSleep.delete(sessionId);
  hostBySession.delete(sessionId);
  sendingBySession.delete(sessionId);
  publishThreadComments([sessionId]);
}

/**
 * Reads the host's list and shows it, unless a write or a newer list overtook
 * the read. `read` answers null when it has no list to give. False when no
 * full list landed since the start (a write overtook it, there was no list, or
 * the newer read that replaced this one failed), so the caller reads again.
 */
export async function readHostThreadComments(
  sessionId: string,
  read: () => Promise<ChatThreadComment[] | null>,
): Promise<boolean> {
  const landedBefore = landedLists.get(sessionId);
  let end = () => {};
  const mark = { changed: false, ended: new Promise<void>((resolve) => { end = resolve; }) };
  pendingReads.set(sessionId, mark);
  try {
    const list = await read();
    if (pendingReads.get(sessionId) !== mark) {
      for (let newer = pendingReads.get(sessionId); newer; newer = pendingReads.get(sessionId)) await newer.ended;
      return landedLists.get(sessionId) !== landedBefore;
    }
    if (mark.changed || !list) return false;
    setThreadComments(sessionId, list);
    return true;
  } finally {
    if (pendingReads.get(sessionId) === mark) pendingReads.delete(sessionId);
    end();
  }
}

// ── Comments a send is taking ──

export type SendingThreadCommentsHandle = {
  /** The message went: its comments leave the list, so none flashes back before the host's next list. */
  commit: () => void;
  /** The message did not go: its comments show again. */
  restore: () => void;
  /** The comments it takes, by `threadCommentKey`. */
  keys: ReadonlySet<string>;
};

/** True for a comment a send other than `sending` is taking. */
export function isTakenByAnotherSend(
  sessionId: string,
  comment: ChatThreadComment,
  sending: SendingThreadCommentsHandle | null,
): boolean {
  const key = threadCommentKey(comment);
  return sendingBySession.get(sessionId)?.some((keys) => keys !== sending?.keys && keys.has(key)) ?? false;
}

/**
 * Hides the comments a send takes, at Enter, from highlights, margin cards and
 * the composer badge. Of `commit` and `restore`, the first call wins.
 */
export function beginSendingThreadComments(
  sessionId: string,
  comments: readonly ChatThreadComment[],
): SendingThreadCommentsHandle {
  const keys: ReadonlySet<string> = new Set(comments.map(threadCommentKey));
  sendingBySession.set(sessionId, [...(sendingBySession.get(sessionId) ?? []), keys]);
  publishThreadComments([sessionId]);
  let open = true;
  const finish = (sent: boolean) => {
    if (!open) return;
    open = false;
    const others = (sendingBySession.get(sessionId) ?? []).filter((entry) => entry !== keys);
    if (others.length) sendingBySession.set(sessionId, others);
    else sendingBySession.delete(sessionId);
    if (sent && hostBySession.has(sessionId)) {
      changeHostThreadComments(sessionId, (host) => host.filter((comment) => !keys.has(threadCommentKey(comment))));
    } else publishThreadComments([sessionId]);
  };
  return { keys, commit: () => finish(true), restore: () => finish(false) };
}

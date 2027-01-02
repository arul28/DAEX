import type { OpenProjectBinding } from "../../../shared/types";
import {
  THREAD_COMMENT_GONE_MESSAGE,
  isLocalThreadComment,
  threadCommentRevision,
  type ChatThreadComment,
  type ChatThreadCommentSelection,
} from "../../../shared/threadComments";
import { BRAND } from "../../../shared/brand";
import { isThreadCommentRevisionChanged, threadCommentRawError } from "./threadCommentErrors";
import {
  dropHeldChange,
  dropHeldComment,
  forgetGoneHeldCopies,
  heldChat,
  heldComment,
  markHeldCommentTried,
  threadCommentsHeldOnDevice,
  type HeldChange,
} from "./threadCommentsHeldOnDevice";
import { outboxChange, outboxChat } from "./threadCommentsOutbox";
import {
  hostThreadComments,
  isTakenByAnotherSend,
  shownThreadComments,
  visibleThreadComments,
  type SendingThreadCommentsHandle,
} from "./threadCommentsState";
import {
  addHostComment,
  flushThreadCommentSync,
  reconcileThreadComments,
  threadCommentCreateArgs,
  threadCommentFailed,
  threadCommentWorkInFlight,
  withInvalidatedBundledThreadComments,
  writeThreadCommentChange,
  type ThreadCommentReach,
  type ThreadCommentsApi,
} from "./threadCommentsSync";

/*
 * What a send does with a chat's comments: which go, getting them to the host
 * first, and which copies on the host it leaves out. A send with no comments
 * carries none, so nothing unsaved ever holds it back.
 */

function goesWithNextSend(comment: ChatThreadComment): boolean {
  return comment.includeInNextSend && !threadCommentFailed(comment.sessionId, comment.id);
}

/** How many comments go with the next send. One the host refused never does. */
export function countCommentsForNextSend(comments: readonly ChatThreadComment[]): number {
  return comments.filter(goesWithNextSend).length;
}

/** How many comments the host refused to save (the composer's comments button marks them). */
export function countFailedThreadComments(comments: readonly ChatThreadComment[]): number {
  return comments.filter((comment) => threadCommentFailed(comment.sessionId, comment.id)).length;
}

/** The comments a send takes at Enter: every ticked one shown, saved or not. */
export function threadCommentsIntendedForSend(sessionId: string): ChatThreadComment[] {
  return visibleThreadComments(sessionId).filter(goesWithNextSend);
}

/** A change that keeps the comment from the next send: a delete or an untick. */
function takesOut(change: HeldChange | null | undefined): boolean {
  return change?.deleted === true || change?.includeInNextSend === false;
}

/**
 * True when a comment of this send is not on the host as shown here, or when
 * the host would add one the person took out and the send can't name it.
 */
export function threadCommentsUnsyncedForSend(sessionId: string, intended: readonly ChatThreadComment[]): boolean {
  if (!intended.length) return false;
  const intendedClientIds = new Set(intended.map((comment) => comment.clientId));
  const chat = outboxChat(sessionId);
  if (chat.comments.some((entry) => intendedClientIds.has(entry.comment.clientId))) return true;
  const host = hostThreadComments(sessionId) ?? [];
  return chat.changes.some((change) => {
    const comment = host.find((entry) => entry.id === change.commentId);
    // Before the host's list arrives (a reload), it may send the comment.
    const hostSends = comment?.includeInNextSend ?? true;
    const goes = !takesOut(change) && (change.includeInNextSend ?? hostSends);
    // Taken out here: the send leaves it out by the client id the host has (`threadCommentClientIdsToExclude`).
    return goes || (hostSends && !(comment ?? change).clientId);
  });
}

/**
 * Gets the comments of a send to the host first, for up to `timeoutMs`. False
 * when one still is not there: the caller sends nothing then. A chat whose
 * computer rests keeps them on this device for the hand-over instead.
 */
export async function flushThreadCommentsForSend(
  sessionId: string,
  reach: ThreadCommentReach,
  intended: readonly ChatThreadComment[],
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // Twice: a call that was out before the link came back may still fail.
  for (let pass = 0; pass < 2; pass += 1) {
    flushThreadCommentSync(sessionId, reach);
    while (threadCommentsUnsyncedForSend(sessionId, intended)) {
      const work = [...threadCommentWorkInFlight(sessionId)];
      const left = deadline - Date.now();
      if (!work.length) break;
      if (left <= 0) {
        console.warn("[thread-comments] send-wait-timeout", { sessionId, pending: work.length });
        return false;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.race(work),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
      ]);
      clearTimeout(timer);
    }
    if (!threadCommentsUnsyncedForSend(sessionId, intended)) return true;
  }
  return false;
}

/** The comments the host has (or this device hands over with the send) for this send right now. */
export function threadCommentsReadyToSend(
  sessionId: string,
  sending: SendingThreadCommentsHandle | null,
): ChatThreadComment[] {
  return shownThreadComments(sessionId).filter((comment) => (
    comment.includeInNextSend
    && !isLocalThreadComment(comment.id)
    && !isTakenByAnotherSend(sessionId, comment, sending)
  ));
}

/**
 * The client ids a send names in `excludeThreadCommentClientIds`: every host
 * copy the person does not see as going with it. That is a comment still kept
 * here, one deleted or unticked here, and one another send is taking.
 * Read after `handOverHeldThreadComments`: what this device still holds then
 * never rides the send, even as a copy a lost answer left on the host.
 */
export function threadCommentClientIdsToExclude(
  sessionId: string,
  sending: SendingThreadCommentsHandle | null,
): string[] {
  const outbox = outboxChat(sessionId);
  const held = heldChat(sessionId);
  const ids = new Set<string>([...outbox.deletedClientIds, ...held.gone]);
  const add = (comment: ChatThreadComment) => {
    if (comment.clientId) ids.add(comment.clientId);
  };
  for (const entry of outbox.comments) add(entry.comment);
  held.comments.forEach(add);
  for (const change of [...outbox.changes, ...held.changes]) {
    if (takesOut(change) && change.clientId) ids.add(change.clientId);
  }
  for (const comment of hostThreadComments(sessionId) ?? []) {
    if (takesOut(outboxChange(sessionId, comment.id)) || isTakenByAnotherSend(sessionId, comment, sending)) add(comment);
  }
  return [...ids];
}

/**
 * The lane-sharing guest comments the owner saw ticked at Enter (`approved`),
 * matched against the chat's list now. The text decides: an owner edit that
 * landed keeps it and has the host's new revision, while a guest's own edit
 * meanwhile changes it. `changed` is true for such an edit, or when the host
 * refused the tick: the send stops then, so the owner reads the new text.
 */
export function guestCommentsForNextSend(
  approved: readonly ChatThreadComment[],
  now: readonly ChatThreadComment[],
): { picks: ChatThreadCommentSelection[]; changed: boolean } {
  const nowById = new Map(now.map((comment) => [comment.id, comment]));
  const picks: ChatThreadCommentSelection[] = [];
  let changed = false;
  for (const comment of approved) {
    if (comment.author?.kind !== "guest") continue;
    const current = nowById.get(comment.id);
    // Deleted meanwhile: there is nothing left to review.
    if (!current) continue;
    if (current.includeInNextSend && current.body === comment.body) {
      picks.push({ id: current.id, revision: threadCommentRevision(current) });
    } else changed = true;
  }
  return { picks, changed };
}

/** True when the host's `takeForSend` will take at least one comment for this send. */
export function hasCommentsHostWillTakeForSend(
  sessionId: string,
  sending: SendingThreadCommentsHandle | null,
  guestPicks: readonly ChatThreadCommentSelection[],
): boolean {
  return guestPicks.length > 0
    || threadCommentsReadyToSend(sessionId, sending).some((comment) => comment.author?.kind !== "guest");
}

// ── Handing over what this device holds (`threadCommentsHeldOnDevice.ts`) ──

/**
 * Runs one of a hand-over's writes on the machine the send goes to: for a
 * chat whose DAEX Cloud computer rests, that computer reached the way the send
 * reaches it (`ChatSendReach`); for any other chat, the chat's pin as it is.
 */
type ThreadCommentSendReach = <T>(write: (pin: OpenProjectBinding) => Promise<T>) => Promise<T>;

/** Applies the changes kept here. The first one wakes a resting computer; the rest then go together. */
async function applyHeldChanges(sessionId: string, api: ThreadCommentsApi, reach: ThreadCommentSendReach): Promise<void> {
  // A change made while a call was out goes in the next pass.
  for (let pass = 0; pass < 3; pass += 1) {
    const [first, ...rest] = heldChat(sessionId).changes;
    if (!first) return;
    const applyOne = async (change: typeof first) => {
      try {
        await writeThreadCommentChange(sessionId, api, change, reach);
        // Applied, unless it changed again while the call was out.
        dropHeldChange(sessionId, change);
      } catch (error) {
        // The guest edited it while this tick waited. This send stops for a
        // review of the new text; the stale tick must not stop the next one too.
        if (isThreadCommentRevisionChanged(error)) {
          dropHeldChange(sessionId, change);
          await reach((callPin) => reconcileThreadComments(sessionId, callPin, api)).catch((readError: unknown) => {
            console.warn("[thread-comments] changed-comment-read-failed", { sessionId, error: threadCommentRawError(readError) });
          });
        }
        throw error;
      }
    };
    await applyOne(first);
    await Promise.all(rest.map(applyOne));
  }
}

/**
 * Hands the comments this device holds for the next send to the chat's
 * computer, in the order they were written, right before the send goes (the
 * send wakes the computer anyway).
 */
export async function handOverHeldThreadComments(
  sessionId: string,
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
      const existingHostIds = new Set((hostThreadComments(sessionId) ?? []).map((comment) => comment.id));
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
        return withInvalidatedBundledThreadComments(
          sessionId,
          callPin,
          () => api.create(threadCommentCreateArgs(held), callPin),
        );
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
        saved = await reach((callPin): Promise<ChatThreadComment> => withInvalidatedBundledThreadComments(
          sessionId,
          callPin,
          () => api.update({
            sessionId,
            commentId: hostId,
            body: latest.body,
            includeInNextSend: latest.includeInNextSend,
          }, callPin),
        ));
      }
    } catch (error) {
      // A send already took this comment (its earlier hand-over landed): it left once, and never goes twice.
      if (!threadCommentRawError(error).includes(THREAD_COMMENT_GONE_MESSAGE)) throw error;
      saved = null;
    }
    dropHeldComment(sessionId, held.id);
    if (saved) addHostComment(sessionId, saved);
  }
  // Apply any host-comment edits or deletes made while held creates were in flight.
  await applyHeldChanges(sessionId, api, reach);
  await deleteGoneHostCopies(sessionId, api, reach);
}

async function deleteGoneHostCopies(
  sessionId: string,
  api: ThreadCommentsApi,
  reach: ThreadCommentSendReach,
): Promise<void> {
  const gone = new Set(heldChat(sessionId).gone);
  if (!gone.size) return;
  try {
    const list = await reach((callPin) => api.list({ sessionId }, callPin));
    if (!Array.isArray(list)) return;
    const toDelete = list.filter((copy) => copy.clientId && gone.has(copy.clientId));
    if (toDelete.length) {
      await Promise.all(toDelete.map((copy) => (
        writeThreadCommentChange(sessionId, api, { commentId: copy.id, deleted: true }, reach)
      )));
    }
    forgetGoneHeldCopies(sessionId, gone);
  } catch (error) {
    // The send names these copies in its exclusion list, so none rides it; the next hand-over tries again.
    console.warn("[thread-comments] held-gone-cleanup-failed", { sessionId, error: threadCommentRawError(error) });
  }
}

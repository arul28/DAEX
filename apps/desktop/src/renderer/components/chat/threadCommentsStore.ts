import { useEffect, useRef, useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type { ChatThreadComment } from "../../../shared/threadComments";
import { hostThreadComments, subscribeThreadComments, visibleThreadComments } from "./threadCommentsState";
import {
  flushThreadCommentSync,
  hasUnsavedThreadComments,
  moveOutboxToDevice,
  openThreadCommentChat,
  refreshThreadComments,
} from "./threadCommentsSync";

/*
 * Thread comments of one chat, for the UI. The parts:
 * `threadCommentsState.ts` what shows, `threadCommentsSync.ts` saving to the
 * host, `threadCommentsOutbox.ts` what is not saved yet,
 * `threadCommentsHeldOnDevice.ts` what waits while the computer rests, and
 * `threadCommentsSend.ts` what a send takes.
 */
const EMPTY: ChatThreadComment[] = [];

/**
 * Subscribes to one chat's comments, loads them when the chat opens, and gets
 * unsaved ones to the host after a reconnect, `online` or a tab coming back.
 * Pass a null session to opt out (subagent views, drafts). `pin` is null while
 * the chat can't be read here; `machineRests` says its computer is asleep.
 */
export function useThreadComments(
  sessionId: string | null | undefined,
  pin: OpenProjectBinding | null | undefined,
  machineRests: boolean,
  connectionMark: string,
  turnActive: boolean,
): ChatThreadComment[] {
  const comments = useSyncExternalStore(
    subscribeThreadComments,
    () => (sessionId ? visibleThreadComments(sessionId) : EMPTY),
    () => EMPTY,
  );
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;

  useEffect(() => (sessionId ? openThreadCommentChat(sessionId) : undefined), [sessionId]);

  // The computer went to rest: nothing here may wake it, so unsaved work waits for a send.
  useEffect(() => {
    if (sessionId && machineRests) moveOutboxToDevice(sessionId);
  }, [machineRests, sessionId]);

  const previous = useRef<{ sessionId: typeof sessionId; pinKey: string | null; connectionMark: string; turnActive: boolean } | null>(null);
  useEffect(() => {
    const last = previous.current;
    previous.current = { sessionId, pinKey, connectionMark, turnActive };
    const current = pinRef.current;
    if (!sessionId || !current) return;
    // Re-open on a new connection, even if the machine has the same pin.
    // A lost send acknowledgement can leave no live update or reply at all.
    const reopened = !last || last.sessionId !== sessionId || last.pinKey !== pinKey;
    // A first look is no reconnect: the bundle's own mark keeps an earlier connection's comments out.
    const reconnected = Boolean(last && last.pinKey === pinKey && connectionMark && last.connectionMark !== connectionMark);
    const finishedWithComments = last?.turnActive && !turnActive && current.kind === "remote" && hostThreadComments(sessionId)?.length;
    if (reopened || reconnected) {
      if (hasUnsavedThreadComments(sessionId)) flushThreadCommentSync(sessionId, { pin: current, machineRests });
      void refreshThreadComments(sessionId, current, {
        preferOpenBundle: true,
        connectionMark,
        allowCachedReuse: !reconnected,
      });
    } else if (finishedWithComments) {
      void refreshThreadComments(sessionId, current);
    }
  }, [connectionMark, machineRests, pinKey, sessionId, turnActive]);

  // Recover quickly from flaky Wi-Fi/cellular drops or sleeping browser tabs.
  useEffect(() => {
    if (!sessionId) return undefined;
    const recover = () => {
      const current = pinRef.current;
      if (!current) return;
      if (hasUnsavedThreadComments(sessionId)) flushThreadCommentSync(sessionId, { pin: current, machineRests });
      if (current.kind === "remote") void refreshThreadComments(sessionId, current);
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
  }, [machineRests, sessionId]);

  return comments;
}

/** Asks the open thread to scroll to a comment and open it. */
export const THREAD_COMMENT_FOCUS_EVENT = "ade:thread-comment-focus";

export function requestThreadCommentFocus(comment: ChatThreadComment): void {
  window.dispatchEvent(new CustomEvent(THREAD_COMMENT_FOCUS_EVENT, { detail: { sessionId: comment.sessionId, commentId: comment.id } }));
}

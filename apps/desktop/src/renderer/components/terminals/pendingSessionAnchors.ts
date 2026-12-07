import { createKeyedPendingStore } from "../../lib/pendingRequestChannel";

/**
 * One-shot "position this session's content when it next mounts" queue.
 * Set by deeplink navigation (/work?sessionId=...&event=N / &offset=N) and by
 * ⌘K search-result activation; consumed by the chat message list (event
 * sequence anchor) or the terminal view (scrollback byte offset) for that
 * session. Keyed by session id via `createKeyedPendingStore`, so no anchor prop
 * has to thread through the Work tab tree.
 */
export type SessionAnchor = {
  /** Chat anchor: event sequence number of the message to scroll to. */
  event?: number;
  /** Terminal anchor: byte offset into the session scrollback. */
  offset?: number;
};

const anchors = createKeyedPendingStore<SessionAnchor>();
const anchorListenersBySessionId = new Map<string, Set<() => void>>();

export function setPendingSessionAnchor(sessionId: string, anchor: SessionAnchor): void {
  if (anchor.event == null && anchor.offset == null) return;
  anchors.set(sessionId, anchor);
  const listeners = anchorListenersBySessionId.get(sessionId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function subscribePendingSessionAnchor(
  sessionId: string,
  listener: () => void,
): () => void {
  let listeners = anchorListenersBySessionId.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    anchorListenersBySessionId.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = anchorListenersBySessionId.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) anchorListenersBySessionId.delete(sessionId);
  };
}

export const takePendingSessionAnchor = anchors.take;

/** Non-consuming read, for callers that need to check before the surface mounts. */
export const peekPendingSessionAnchor = anchors.peek;

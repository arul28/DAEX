/**
 * What a chat does when its live feed may have missed something.
 *
 * The feed brings a chat's rows as they are written. A computer that wakes or
 * restarts starts a new feed at "now", so a row written just before it opened
 * reaches the chat only by a read of its history. Two things ask for one:
 *
 * - the feed says so itself (`onFeedResync`), and
 * - a message has arrived (the account's queue delivered it, or the chat's
 *   computer answered its send) and the chat still does not show it. That read
 *   repeats a few times and then stops. A queued message's bubble stays, and
 *   the line under the chat no longer says that the agent is starting. A read
 *   that failed proves nothing, so only one that worked can be the last.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CloudChatQueuedMessage } from "../../../../../account-directory/src/cloud/contract";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";

/** The waits before each read for a delivered message without a row. The last one repeats until a read works. */
const DELIVERED_ROW_REREAD_MS = [1_000, 3_000, 8_000, 20_000] as const;

/** Rows only an agent at work writes. Notices, statuses and the person's own messages are not proof. */
const AGENT_WORK_EVENT_TYPES: ReadonlySet<AgentChatEventEnvelope["event"]["type"]> = new Set([
  "text",
  "reasoning",
  "command",
  "tool_call",
  "tool_result",
  "file_change",
  "web_search",
  "plan",
  "todo_update",
] as const);

/** Whether the agent did something in this chat after `sinceMs`. Reads back from the newest row only as far as that time. */
export function agentWorkedSince(events: readonly AgentChatEventEnvelope[], sinceMs: number): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const envelope = events[index]!;
    const at = Date.parse(envelope.timestamp);
    if (Number.isFinite(at) && at <= sinceMs) return false;
    if (AGENT_WORK_EVENT_TYPES.has(envelope.event.type)) return true;
  }
  return false;
}

/**
 * One read at a time for each chat, and one more after it for everything that
 * asked meanwhile. A feed that comes back after a gap can ask many times at
 * once, and each read merges the chat's whole end again.
 */
export function oneReadAtATime(read: (sessionId: string) => Promise<boolean>): (sessionId: string) => Promise<boolean> {
  const running = new Map<string, { now: Promise<boolean>; next: Promise<boolean> | null }>();
  const start = (sessionId: string): Promise<boolean> => {
    const entry = { now: read(sessionId).catch(() => false), next: null as Promise<boolean> | null };
    running.set(sessionId, entry);
    void entry.now.then(() => {
      if (!entry.next) running.delete(sessionId);
    });
    return entry.now;
  };
  return (sessionId) => {
    const entry = running.get(sessionId);
    if (!entry) return start(sessionId);
    entry.next ??= entry.now.then(() => start(sessionId));
    return entry.next;
  };
}

const NOTHING_WAITS: readonly CloudChatQueuedMessage[] = [];

export function useChatFeedCatchUp(args: {
  /** The chat on screen, or null while it can't be read. */
  sessionId: string | null;
  visible: boolean;
  /** The chat's connection to its computer (`useRemoteConnectionMark`): "" while there is none. */
  connectionMark: string;
  /** The account queue's messages that the transcript does not show yet. */
  queued: readonly CloudChatQueuedMessage[];
  /** Messages this window sent that the chat's computer took, and that the transcript does not show yet. */
  sentIds: readonly string[];
  /** The chat runs here: there is no connection to wait for. */
  onThisComputer: boolean;
  events: readonly AgentChatEventEnvelope[];
  /**
   * Reads the newest part of the chat again and merges it: no row shows twice,
   * none is lost. False: it did not read (it failed, or the view shows an older part).
   */
  readHistory: (sessionId: string) => Promise<boolean>;
  /** The reads ran out, and the chat's history holds no row for these `sentIds`. */
  onNoRow: (sessionId: string, sentIds: ReadonlySet<string>) => void;
}): {
  onFeedResync: () => void;
  /** The queued messages the agent still has to start on: none once it worked, or once the reads for them ran out. */
  waiting: readonly CloudChatQueuedMessage[];
} {
  const { sessionId, visible, connectionMark, queued, sentIds, onThisComputer, events, readHistory, onNoRow } = args;
  const [gaveUpOn, setGaveUpOn] = useState<ReadonlySet<string>>(() => new Set());

  const latest = useRef({ sessionId, visible, sentIds, readHistory, onNoRow });
  latest.current = { sessionId, visible, sentIds, readHistory, onNoRow };
  const onFeedResync = useCallback(() => {
    const { sessionId: chatId, visible: shown, readHistory: read } = latest.current;
    if (chatId && shown) void read(chatId);
  }, []);

  const arrivedIds = [
    ...queued.flatMap((message) => (message.state === "delivered" ? [message.messageId] : [])),
    ...sentIds,
  ].filter((id) => !gaveUpOn.has(id)).join("\0");
  const reachable = onThisComputer || connectionMark !== "";
  useEffect(() => {
    if (!sessionId || !visible || !reachable || !arrivedIds) return undefined;
    let stopped = false;
    let timer = 0;
    const readAfterWait = (attempt: number) => {
      timer = window.setTimeout(() => {
        void latest.current.readHistory(sessionId).then((didRead) => {
          // The row came: `arrivedIds` changed, and this effect ended.
          if (stopped) return;
          const last = DELIVERED_ROW_REREAD_MS.length - 1;
          if (!didRead || attempt < last) {
            readAfterWait(Math.min(attempt + 1, last));
            return;
          }
          const ids = new Set(arrivedIds.split("\0"));
          setGaveUpOn((before) => new Set([...before, ...ids]));
          const sent = latest.current.sentIds.filter((id) => ids.has(id));
          if (sent.length) latest.current.onNoRow(sessionId, new Set(sent));
        });
      }, DELIVERED_ROW_REREAD_MS[attempt]);
    };
    readAfterWait(0);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [arrivedIds, connectionMark, reachable, sessionId, visible]);

  const waiting = useMemo(() => {
    const open = queued.filter((message) => !gaveUpOn.has(message.messageId));
    if (open.length === 0) return NOTHING_WAITS;
    const worked = connectionMark !== ""
      && agentWorkedSince(events, Math.min(...open.map((message) => message.createdAt)));
    return worked ? NOTHING_WAITS : open;
  }, [connectionMark, events, gaveUpOn, queued]);

  return { onFeedResync, waiting };
}

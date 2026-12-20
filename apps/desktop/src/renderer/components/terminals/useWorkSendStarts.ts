import { useEffect, useMemo, useSyncExternalStore } from "react";
import { sessionTurnLive, wakingSessionView } from "../../../shared/sessionStatusPresentation";
import type { TerminalSessionSummary } from "../../../shared/types";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { parseIsoTimestampCached } from "../../lib/isoTimestampCache";
import { followCloudQueueWake, pendingCloudSend, subscribeAdeCloudChatQueue } from "../../state/adeCloudChatQueue";
import { useRootAppStore } from "../../state/appStore";
import { getChatSendStarts, subscribeChatSendStarts, type ChatSendStart } from "../chat/chatSendStarts";

// A primitive snapshot avoids re-rendering Work on unrelated queue reads.
function queueStates(starts: readonly ChatSendStart[] | null) {
  return starts?.map((start) => {
    if (!start.viaQueue) return "direct";
    const message = pendingCloudSend(start.sessionId, start.attemptId);
    if (!message) return "inactive";
    if (message.state === "delivered") return "delivered";
    return message.launchId ? "launch" : "pending";
  }).join(",") ?? "";
}

/**
 * Focus can unmount the sending pane before its machine reports a turn.
 * Project the window's bounded send and wake marks onto both rosters until
 * fresh activity takes over. Never write these rows back to the machine.
 */
export function useWorkSendStarts(enabled: boolean, grid: boolean) {
  const waking = useRootAppStore((state) => enabled ? state.cloudWakingSinceBySessionId : null);
  const starts = useSyncExternalStore(subscribeChatSendStarts, () => enabled ? getChatSendStarts() : null);
  const snapshot = useSyncExternalStore(subscribeAdeCloudChatQueue, () => queueStates(starts));
  const queued = useMemo(() => snapshot.split(","), [snapshot]);
  const visible = useDocumentVisible();
  useEffect(() => {
    if (!grid || !starts) return;
    const stops: (() => void)[] = [];
    starts.forEach((start, index) => {
      // A claimed ("sending") message can still fail or need sign-in.
      if (queued[index] !== "pending" && !(visible && queued[index] === "launch")) return;
      const message = pendingCloudSend(start.sessionId, start.attemptId);
      if (message) stops.push(followCloudQueueWake(
        message.machineKey, message.chatId, message.messageId, message.launchId ? message.createdAt : null,
      ));
    });
    return () => stops.forEach((stop) => stop());
  }, [grid, queued, starts, visible]);
  return useMemo(() => {
    const since = new Map(Object.entries(waking ?? {}));
    starts?.forEach((start, index) => {
      if (queued[index] !== "inactive") since.set(start.sessionId, new Date(start.startedAtMs).toISOString());
    });
    return (rows: TerminalSessionSummary[]) => {
      if (!since.size) return rows;
      let next: TerminalSessionSummary[] | undefined;
      rows.forEach((row, index) => {
        const at = since.get(row.id);
        if (!at || sessionTurnLive(row) || row.signInNeeded) return;
        const sent = parseIsoTimestampCached(at);
        if ([row.lastActivityAt, row.chatIdleSinceAt, row.endedAt, row.lastTurnFailedAt, row.attentionRequestedAt]
          .some((stamp) => parseIsoTimestampCached(stamp) >= sent)) return;
        next ??= rows.slice();
        next[index] = wakingSessionView(row, at);
      });
      return next ?? rows;
    };
  }, [queued, starts, waking]);
}

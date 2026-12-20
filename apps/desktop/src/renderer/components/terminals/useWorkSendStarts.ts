import { useEffect, useMemo, useSyncExternalStore } from "react";
import { sessionTurnLive, wakingSessionView } from "../../../shared/sessionStatusPresentation";
import type { TerminalSessionSummary } from "../../../shared/types";
import { parseIsoTimestampCached } from "../../lib/isoTimestampCache";
import { followCloudQueueWake, pendingCloudSend, subscribeAdeCloudChatQueue } from "../../state/adeCloudChatQueue";
import { useRootAppStore } from "../../state/appStore";
import { getChatSendStarts, subscribeChatSendStarts, type ChatSendStart } from "../chat/chatSendStarts";

// A primitive snapshot avoids re-rendering Work on unrelated queue reads.
function queueStates(starts: readonly ChatSendStart[] | null) {
  return starts?.map((start) => {
    if (!start.viaQueue) return "direct";
    const message = pendingCloudSend(start.sessionId, start.attemptId);
    return message?.state ?? "inactive";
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
  useEffect(() => {
    if (!grid || !starts || !queued.includes("queued")) return;
    const stops: (() => void)[] = [];
    starts.forEach((start, index) => {
      if (queued[index] !== "queued") return;
      const message = pendingCloudSend(start.sessionId, start.attemptId);
      if (message) stops.push(followCloudQueueWake(message.machineKey, message.chatId));
    });
    return () => stops.forEach((stop) => stop());
  }, [grid, queued, starts]);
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

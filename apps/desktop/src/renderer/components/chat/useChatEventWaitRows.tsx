import type { ChatEventWait } from "../../../shared/chatEventWait";
import type { OpenProjectBinding } from "../../../shared/types";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { EventWaitRows } from "../automations/EventWaitRows";
import { isActiveEventWait } from "../automations/eventWaitPresentation";
import { useActiveWaitSnapshot } from "../automations/useActiveWaitSnapshot";
import { useCtoHomeBridge } from "../cto/ctoHomeBridge";

export type ChatEventWaits = {
  rows: ChatEventWait[];
  /** The last read failed: `rows` are the last known ones, maybe none. */
  failed: boolean;
  refresh: () => void;
  cancel: (wait: ChatEventWait) => void;
};

const DAY_MS = 24 * 60 * 60_000;

/**
 * The waits still running, and one that failed: the chat was not woken and
 * nothing else says so. A failed one leaves once a newer wait takes its place,
 * or a day after it failed. An older host does not say when that was: there it
 * leaves a day after its deadline, the last moment it can fail.
 */
function shownEventWaits(waits: ChatEventWait[], nowMs: number): ChatEventWait[] {
  const newest = Math.max(...waits.map((wait) => Date.parse(wait.createdAt)));
  return waits.filter((wait) => isActiveEventWait(wait) || (
    wait.status === "failed"
    && Date.parse(wait.createdAt) >= newest
    && Date.parse(wait.failedAt ?? wait.expiresAt) + DAY_MS > nowMs
  ));
}

/**
 * The chat's event waits, or null when there is nothing to show. Only events
 * for the visible chat refresh them.
 */
export function useChatEventWaits(
  sessionId: string | null | undefined,
  pin: OpenProjectBinding | null,
  { includeFailed = false }: { includeFailed?: boolean } = {},
): ChatEventWaits | null {
  const bridge = useCtoHomeBridge(pin);
  const { snapshot, refresh, cancel } = useActiveWaitSnapshot(sessionId && bridge ? {
    key: JSON.stringify([sessionId, bridge.key]),
    read: () => bridge.listEventWaits(includeFailed ? { sessionId, includeHistory: true } : { sessionId }),
    cancel: ({ id }) => bridge.cancelEventWait({ sessionId, id }),
    subscribe: (reload) => bridge.onEvent(({ sessionId: id, event }) => {
      if (id === sessionId && event.type === "session_meta_updated" && event.eventWaitsChanged) void reload();
    }),
  } : null);
  const nowMs = useMinuteClock(includeFailed && (snapshot?.rows.some((wait) => wait.status === "failed") ?? false));
  if (!snapshot) return null;
  const rows = includeFailed ? shownEventWaits(snapshot.rows, nowMs) : snapshot.rows;
  if (!rows.length && !snapshot.failed) return null;
  return { rows, failed: snapshot.failed, refresh, cancel };
}

/** The waits as their own titled card, for a surface with no Schedule section. */
export function useChatEventWaitRows(sessionId: string | null | undefined, pin: OpenProjectBinding | null) {
  const waits = useChatEventWaits(sessionId, pin);
  if (!waits) return null;
  return (
    <section className="my-3">
      <div className="kit-eyebrow mb-2">Waiting for events</div>
      <EventWaitRows waits={waits.rows} onCancel={waits.cancel} onRetry={waits.failed ? waits.refresh : undefined} />
    </section>
  );
}

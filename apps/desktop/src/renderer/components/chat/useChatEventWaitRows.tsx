import type { OpenProjectBinding } from "../../../shared/types";
import { EventWaitRows } from "../automations/EventWaitRows";
import { useActiveWaitSnapshot } from "../automations/useActiveWaitSnapshot";
import { useCtoHomeBridge } from "../cto/ctoHomeBridge";

/** Only events for the visible chat refresh its wait list. */
export function useChatEventWaitRows(sessionId: string | null | undefined, pin: OpenProjectBinding | null) {
  const bridge = useCtoHomeBridge(pin);
  const { snapshot, refresh, cancel } = useActiveWaitSnapshot(sessionId && bridge ? {
    key: JSON.stringify([sessionId, bridge.key]),
    read: () => bridge.listEventWaits({ sessionId }),
    cancel: ({ id }) => bridge.cancelEventWait({ sessionId, id }),
    subscribe: (reload) => bridge.onEvent(({ sessionId: id, event }) => {
      if (id === sessionId && event.type === "session_meta_updated" && event.eventWaitsChanged) void reload();
    }),
  } : null);
  if (!snapshot || (!snapshot.rows.length && !snapshot.failed)) return null;
  return (
    <section className="my-3">
      <div className="kit-eyebrow mb-2">Waiting for events</div>
      <EventWaitRows waits={snapshot.rows} onCancel={cancel} onRetry={snapshot.failed ? refresh : undefined} />
    </section>
  );
}

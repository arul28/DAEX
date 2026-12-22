import { useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type { ChatEventWait } from "../../../shared/chatEventWait";
import { showToast } from "../app/toast/toastStore";
import { EventWaitRows } from "../automations/EventWaitRows";
import { useCtoHomeBridge } from "../cto/ctoHomeBridge";

/** A pinned read on open, then only when this chat's durable waits change. */
export function useChatEventWaitRows(sessionId: string | null | undefined, pin: OpenProjectBinding | null) {
  const bridge = useCtoHomeBridge(pin);
  const ref = useRef(bridge);
  ref.current = bridge;
  const key = sessionId && bridge ? JSON.stringify([sessionId, bridge.key]) : null;
  const [snapshot, setSnapshot] = useState<{ key: string; rows: ChatEventWait[] }>();
  useEffect(() => {
    const home = ref.current;
    if (!key || !sessionId || !home) return;
    let disposed = false;
    let generation = 0;
    const reload = async () => {
      const request = ++generation;
      try {
        const rows = await home.listEventWaits({ sessionId });
        if (!disposed && request === generation) setSnapshot({ key, rows });
      } catch (error) {
        if (disposed || request !== generation) return;
        console.warn("chat.event_wait_load_failed", error);
        setSnapshot(undefined);
      }
    };
    const stop = home.onEvent(({ sessionId: id, event }) => {
      if (id === sessionId && event.type === "session_meta_updated" && event.eventWaitsChanged) void reload();
    });
    void reload();
    return () => { disposed = true; stop(); };
  }, [key, sessionId]);

  if (!key || !sessionId || !bridge || key !== snapshot?.key || !snapshot.rows.length) return null;
  const cancel = async (wait: ChatEventWait) => {
    try {
      await bridge.cancelEventWait({ sessionId, id: wait.id });
      setSnapshot(current => current?.key === key ? { key, rows: current.rows.filter(row => row.id !== wait.id) } : current);
    } catch (error) {
      console.warn("chat.event_wait_cancel_failed", error);
      showToast({ tone: "error", title: "Couldn’t cancel the wait. Check Automations for its latest status." });
    }
  };
  return (
    <section className="my-3">
      <div className="kit-eyebrow mb-2">Waiting for events</div>
      <EventWaitRows waits={snapshot.rows} onCancel={cancel} />
    </section>
  );
}

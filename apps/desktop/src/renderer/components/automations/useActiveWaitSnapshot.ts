import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatEventWait } from "../../../shared/chatEventWait";
import { useWindowInFront } from "../../hooks/useWindowInFront";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { showToast } from "../app/toast/toastStore";
import { confirmCancelEventWait } from "./confirmCancelEventWait";

type WaitSource = {
  key: string;
  read: () => Promise<ChatEventWait[]>;
  cancel: (wait: ChatEventWait) => Promise<unknown>;
  subscribe?: (refresh: () => void) => () => void;
};

/** One read on open, on a host change, or on returning to a web tab without push. */
export function useActiveWaitSnapshot(source: WaitSource | null) {
  // Scout bridges can wrap a remote pin in a composite key. Never reuse
  // stale rows across a sign-out, even if the next account has the same pin.
  const epoch = useAccountOwnedDropEpoch();
  const key = source ? JSON.stringify([epoch, source.key]) : null;
  const sourceRef = useRef<WaitSource | null>(null);
  sourceRef.current = source && key ? { ...source, key } : null;
  const [snapshot, setSnapshot] = useState<{ key: string; rows: ChatEventWait[]; failed: boolean }>();
  const generation = useRef(0);
  const confirming = useRef<AbortController | null>(null);
  const invalidate = useCallback(() => {
    generation.current += 1;
    // An open "Cancel this wait?" was about the list being left.
    confirming.current?.abort();
  }, []);
  const refresh = useCallback(async () => {
    const target = sourceRef.current;
    if (!target) return;
    const request = ++generation.current;
    try {
      const rows = await target.read();
      if (generation.current === request) setSnapshot({ key: target.key, rows, failed: false });
    } catch (error) {
      if (generation.current !== request) return;
      console.warn("chat.event_wait_load_failed", error);
      setSnapshot(current => ({
        key: target.key,
        rows: current?.key === target.key ? current.rows : [],
        failed: true,
      }));
    }
  }, []);
  useEffect(() => {
    if (!key) { setSnapshot(undefined); return; }
    const stop = sourceRef.current?.subscribe?.(refresh);
    void refresh();
    return () => {
      invalidate();
      stop?.();
    };
  }, [key, refresh, invalidate]);

  // Coalesce visibility and focus into a single activation. Idle web Scouts
  // can miss push events while a tab is away.
  const inFront = useWindowInFront();
  const wasInFront = useRef(inFront);
  useEffect(() => {
    if (inFront && !wasInFront.current && isWebClientMode()) void refresh();
    wasInFront.current = inFront;
  }, [inFront, refresh]);

  const cancel = async (wait: ChatEventWait) => {
    if (!source) return;
    const question = new AbortController();
    confirming.current = question;
    if (!(await confirmCancelEventWait(wait, question.signal))) return;
    try {
      await source.cancel(wait);
      if (sourceRef.current?.key !== key) return;
      // Supersede a stale read without dropping a concurrent new wait.
      void refresh();
      setSnapshot(current => current?.key === key
        ? { ...current, rows: current.rows.filter(row => row.id !== wait.id) }
        : current);
    } catch (error) {
      console.warn("chat.event_wait_cancel_failed", error);
      showToast({ tone: "error", title: "Couldn’t cancel this wait" });
      if (sourceRef.current?.key === key) void refresh();
    }
  };
  return { snapshot: snapshot?.key === key ? snapshot : undefined, refresh, cancel };
}

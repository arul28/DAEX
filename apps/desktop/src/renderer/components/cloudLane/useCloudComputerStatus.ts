import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudComputerLiveStatus } from "./machineCard/cloudMachineCardModel";

/**
 * A lane computer's live status (`window.ade.cloud.computerStatus`), read
 * when its menu or card opens: never a wake. Account level, by the computer's
 * DAEX Cloud id, like the list (the server reads it wherever the lane runs).
 * A read this window made in the last `KEEP_MS` is shown at once and not
 * asked again, so opening the menu twice costs one read. `refresh` reads
 * again past that copy (the card's ↻ and its open-only live poll,
 * `useOpenOnlyLivePoll`), keeping the last answer on screen meanwhile.
 */

const KEEP_MS = 20_000;
const kept = new Map<string, { at: number; status: CloudComputerLiveStatus | null }>();

/** Drops the kept read after this window changed the computer (a sleep, a wake), so the next open reads again. */
export function forgetCloudComputerStatus(instanceId: string): void {
  kept.delete(instanceId);
}

export type CloudComputerStatusRead = {
  status: CloudComputerLiveStatus | null;
  loading: boolean;
  /** A `refresh` is on its way (the last answer stays shown). */
  refreshing: boolean;
  /** The last read failed (logged once per read); `retry` asks again. A failure is never kept. */
  failed: boolean;
  retry: () => void;
  /** Reads again now, past the kept copy. */
  refresh: () => void;
};

type StatusState = { id: string; status: CloudComputerLiveStatus | null; loading: boolean; refreshing: boolean; failed: boolean };

export function useCloudComputerStatus(instanceId: string | null): CloudComputerStatusRead {
  const id = instanceId ?? "";
  const fresh = instanceId ? kept.get(instanceId) : undefined;
  const initial = fresh && Date.now() - fresh.at < KEEP_MS ? fresh : null;
  const [state, setState] = useState<StatusState>(() => ({
    id,
    status: initial?.status ?? null,
    loading: instanceId != null && initial == null,
    refreshing: false,
    failed: false,
  }));
  const [attempt, setAttempt] = useState(0);
  const forceRef = useRef(false);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const refresh = useCallback(() => {
    forceRef.current = true;
    setAttempt((value) => value + 1);
  }, []);
  useEffect(() => {
    if (!instanceId) {
      setState({ id: "", status: null, loading: false, refreshing: false, failed: false });
      return;
    }
    const force = forceRef.current;
    forceRef.current = false;
    const hit = kept.get(instanceId);
    if (!force && hit && Date.now() - hit.at < KEEP_MS) {
      setState({ id: instanceId, status: hit.status, loading: false, refreshing: false, failed: false });
      return;
    }
    const read = window.ade?.cloud?.computerStatus;
    if (!read) {
      setState({ id: instanceId, status: null, loading: false, refreshing: false, failed: false });
      return;
    }
    let live = true;
    setState((current) => {
      const same = current.id === instanceId;
      const status = same ? current.status : null;
      // A refresh keeps the last answer and its layout; only a first read shows "Reading…".
      return { id: instanceId, status, loading: status == null, refreshing: status != null, failed: false };
    });
    void read(instanceId).then(
      (status) => {
        const next = (status ?? null) as CloudComputerLiveStatus | null;
        kept.set(instanceId, { at: Date.now(), status: next });
        if (live) setState({ id: instanceId, status: next, loading: false, refreshing: false, failed: false });
      },
      (error: unknown) => {
        // The card still shows what the list and the account say, with a quiet "Try again".
        console.warn("[cloud] reading a lane computer's status failed", error);
        if (live) setState((current) => ({ id: instanceId, status: current.id === instanceId ? current.status : null, loading: false, refreshing: false, failed: true }));
      },
    );
    return () => {
      live = false;
    };
  }, [instanceId, attempt]);
  return state.id === id
    ? { status: state.status, loading: state.loading, refreshing: state.refreshing, failed: state.failed, retry, refresh }
    : { status: null, loading: instanceId != null, refreshing: false, failed: false, retry, refresh };
}

/** How often an open card reads its machine again. */
export const CLOUD_CARD_LIVE_MS = 12_000;

/**
 * The open card's live poll: while `active` (the card is mounted and its
 * machine is awake or starting) and the window is visible, `read` every
 * `CLOUD_CARD_LIVE_MS`. It stops at once on close (unmount), on a hidden
 * window, or when the machine rests, and reads once on the way back to a
 * visible window. Reads only: nothing here wakes a machine.
 */
export function useOpenOnlyLivePoll(read: () => void, active: boolean, everyMs = CLOUD_CARD_LIVE_MS): void {
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!active || typeof document === "undefined" || typeof window === "undefined") return undefined;
    let timer: number | null = null;
    const start = () => {
      if (timer == null && !document.hidden) timer = window.setInterval(() => readRef.current(), everyMs);
    };
    const stop = () => {
      if (timer != null) window.clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
        return;
      }
      readRef.current();
      start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, everyMs]);
}

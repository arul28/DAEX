import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudComputerStatus } from "../../../shared/adeCloud";
import { reportCloudPollFailure } from "./cloudPollFailures";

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
const kept = new Map<string, { at: number; seq: number; status: CloudComputerStatus | null }>();
/** Every read gets a number; an answer only replaces the kept copy when no later read has landed. */
let readSeq = 0;

/** Drops the kept read after this window changed the computer (a sleep, a wake, cleared caches), so the next open reads again. */
export function forgetCloudComputerStatus(instanceId: string): void {
  kept.delete(instanceId);
}

export type CloudComputerStatusRead = {
  status: CloudComputerStatus | null;
  loading: boolean;
  /** A `refresh` is on its way (the last answer stays shown). */
  refreshing: boolean;
  /** The last read failed (logged once per read); `retry` asks again. A failure is never kept. */
  failed: boolean;
  /** Asks again after a failure, past the kept copy. */
  retry: () => void;
  /** Reads again now, past the kept copy. */
  refresh: () => void;
};

type StatusState = { id: string; status: CloudComputerStatus | null; loading: boolean; refreshing: boolean; failed: boolean };

export function useCloudComputerStatus(instanceId: string): CloudComputerStatusRead {
  const fresh = kept.get(instanceId);
  const initial = fresh && Date.now() - fresh.at < KEEP_MS ? fresh : null;
  const [state, setState] = useState<StatusState>(() => ({
    id: instanceId,
    status: initial?.status ?? null,
    loading: initial == null,
    refreshing: false,
    failed: false,
  }));
  const [attempt, setAttempt] = useState(0);
  const forceRef = useRef(false);
  // The read on its way, if any: a poll tick while it is slow waits for it rather than cancelling it.
  const pendingRef = useRef(0);
  // A retry and a refresh both read past the kept copy (it may be the stale answer being retried).
  const refresh = useCallback(() => {
    if (pendingRef.current) return;
    forceRef.current = true;
    setAttempt((value) => value + 1);
  }, []);
  useEffect(() => {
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
    const seq = ++readSeq;
    pendingRef.current = seq;
    const settle = () => { if (pendingRef.current === seq) pendingRef.current = 0; };
    setState((current) => {
      const same = current.id === instanceId;
      const status = same ? current.status : null;
      // A refresh keeps the last answer and its layout; only a first read shows "Reading…".
      return { id: instanceId, status, loading: status == null, refreshing: status != null, failed: false };
    });
    void read(instanceId).then(
      (status) => {
        settle();
        const next = status ?? null;
        const last = kept.get(instanceId);
        // Main answers null when a read fails (it reports it). After a good answer that is a failed read, not "can't be
        // read": keep the last figures and offer Try again instead of blanking the card.
        if (next == null && last?.status) {
          if (live) setState((current) => ({ id: instanceId, status: current.id === instanceId ? current.status ?? last.status : last.status, loading: false, refreshing: false, failed: true }));
          return;
        }
        // A slower, older read (another card's, say) must not replace a newer answer.
        if (!last || last.seq < seq) kept.set(instanceId, { at: Date.now(), seq, status: next });
        if (live) setState({ id: instanceId, status: next, loading: false, refreshing: false, failed: false });
      },
      (error: unknown) => {
        settle();
        // The card still shows what the list and the account say, with "Try again".
        reportCloudPollFailure("computer_status", error);
        if (live) setState((current) => ({ id: instanceId, status: current.id === instanceId ? current.status : null, loading: false, refreshing: false, failed: true }));
      },
    );
    return () => {
      live = false;
    };
  }, [instanceId, attempt]);
  return state.id === instanceId
    ? { status: state.status, loading: state.loading, refreshing: state.refreshing, failed: state.failed, retry: refresh, refresh }
    : { status: null, loading: true, refreshing: false, failed: false, retry: refresh, refresh };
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

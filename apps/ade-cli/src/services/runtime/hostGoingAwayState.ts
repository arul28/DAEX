import {
  HOST_GOING_AWAY_EXPIRY_MS,
  type SyncHostGoingAwayReason,
} from "../../../../desktop/src/shared/hostGoingAway";
import type { SyncHostGoingAway } from "../../../../desktop/src/shared/types/sync";

/**
 * "This brain is going away" (OS sleep, graceful quit, drain, or DAEX Cloud
 * idle rest), held for the process that is about to pause or stop.
 *
 * Read by the sync host (`hello_ok.hostHealth.goingAway` and live `host_health`
 * pushes to every connected desktop, web client, and phone) so peers learn
 * immediately instead of waiting 22-30 s for silent-link liveness timeouts.
 *
 * Fails closed after `HOST_GOING_AWAY_EXPIRY_MS` so a cancelled sleep or
 * aborted shutdown never leaves peers seeing a permanently departing host.
 */

type HostGoingAwayRecord = { reason: SyncHostGoingAwayReason; startedAtMs: number };

let current: HostGoingAwayRecord | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function clearExpiryTimer(): void {
  if (!expiryTimer) return;
  clearTimeout(expiryTimer);
  expiryTimer = null;
}

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A listener failure must never delay suspend, shutdown, or cloud rest.
    }
  }
}

/** Sets (or, with null, clears) this brain's going-away announcement and notifies sync hosts synchronously. */
export function setHostGoingAwayState(
  reason: SyncHostGoingAwayReason | null,
  nowMs: number = Date.now(),
): void {
  if (reason == null) {
    clearExpiryTimer();
    if (current == null) return;
    current = null;
    notify();
    return;
  }
  if (current?.reason === reason && nowMs - current.startedAtMs < 1_000) return;
  clearExpiryTimer();
  const record: HostGoingAwayRecord = { reason, startedAtMs: nowMs };
  current = record;
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    if (current !== record) return;
    current = null;
    notify();
  }, HOST_GOING_AWAY_EXPIRY_MS);
  expiryTimer.unref?.();
  notify();
}

/** Current going-away state for `host_health` / `hello_ok`, or null when awake/running. */
export function readHostGoingAwayState(nowMs: number = Date.now()): SyncHostGoingAway | null {
  if (!current) return null;
  const startedAgoMs = Math.max(0, nowMs - current.startedAtMs);
  if (startedAgoMs >= HOST_GOING_AWAY_EXPIRY_MS) {
    clearExpiryTimer();
    current = null;
    return null;
  }
  return {
    reason: current.reason,
    startedAgoMs,
  };
}

export function onHostGoingAwayChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

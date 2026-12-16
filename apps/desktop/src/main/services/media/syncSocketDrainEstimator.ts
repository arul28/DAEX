/**
 * Drain-rate estimator for video/preview streams sharing a sync WebSocket.
 *
 * Samples `sink.pendingBytes()` across frames to infer the link's net drain
 * rate (`bytes/ms`) and adapt each stream's queue budget so video and JPEG
 * previews never bloat the socket past the 512 KiB chat-first wall or starve
 * control replies.
 */

/** Minimum elapsed time between pending-byte samples for drain-rate updates. */
const DRAIN_SAMPLE_MIN_DT_MS = 20;
/** Sustained zero-backlog spell after which the adaptive budget restores to full ceiling. */
const DRAIN_RELAX_QUIET_MS = 2_000;
/** Consecutive non-draining queue duration before tightening the adaptive budget. */
export const SYNC_SOCKET_DRAIN_STALL_TIGHTEN_MS = 100;

export type SyncSocketDrainEstimatorConfig = {
  pendingLimitBytes: number;
  minPendingLimitBytes: number;
  targetQueueMs: number;
};

export type SyncSocketDrainEstimator = {
  observe(currentPending: number, nowMs: number): void;
  notePostSend(currentPending: number, nowMs: number): void;
  effectivePendingLimitBytes(): number;
  readonly drainBytesPerMs: number | null;
  readonly stalledDrainMs: number;
  readonly isStalled: boolean;
};

export function createSyncSocketDrainEstimator(
  config: SyncSocketDrainEstimatorConfig,
): SyncSocketDrainEstimator {
  const pendingLimitBytes = Math.max(0, config.pendingLimitBytes);
  const minPendingLimitBytes = Math.min(pendingLimitBytes, Math.max(0, config.minPendingLimitBytes));
  const targetQueueMs = Math.max(1, config.targetQueueMs);
  const minDrainBytesPerMs = minPendingLimitBytes / targetQueueMs;

  let lastPendingBytes = 0;
  let lastPendingAtMs: number | null = null;
  let drainBytesPerMs: number | null = null;
  let zeroPendingSinceMs: number | null = null;
  let stalledDrainMs = 0;

  return {
    observe(currentPending: number, nowMs: number): void {
      if (lastPendingAtMs !== null) {
        const dt = nowMs - lastPendingAtMs;
        if (currentPending === 0) {
          if (zeroPendingSinceMs === null) {
            zeroPendingSinceMs = nowMs;
          } else if (nowMs - zeroPendingSinceMs >= DRAIN_RELAX_QUIET_MS) {
            drainBytesPerMs = null;
          }
          if (lastPendingBytes > 0 && dt >= 10 && drainBytesPerMs !== null) {
            const lowerBound = lastPendingBytes / dt;
            if (lowerBound > drainBytesPerMs) {
              drainBytesPerMs = drainBytesPerMs * 0.5 + lowerBound * 0.5;
            }
          }
          stalledDrainMs = 0;
        } else {
          zeroPendingSinceMs = null;
          if (lastPendingBytes > 0 && dt >= DRAIN_SAMPLE_MIN_DT_MS) {
            const drained = lastPendingBytes - currentPending;
            if (drained > 0) {
              stalledDrainMs = 0;
              const sample = drained / dt;
              drainBytesPerMs = drainBytesPerMs === null
                ? sample
                : drainBytesPerMs * 0.7 + sample * 0.3;
            } else {
              stalledDrainMs += dt;
              if (stalledDrainMs >= SYNC_SOCKET_DRAIN_STALL_TIGHTEN_MS) {
                drainBytesPerMs = drainBytesPerMs === null
                  ? minDrainBytesPerMs
                  : Math.max(minDrainBytesPerMs, drainBytesPerMs * 0.7);
              }
            }
          }
        }
      }
      lastPendingBytes = currentPending;
      lastPendingAtMs = nowMs;
    },

    notePostSend(currentPending: number, nowMs: number): void {
      lastPendingBytes = currentPending;
      lastPendingAtMs = nowMs;
    },

    effectivePendingLimitBytes(): number {
      if (drainBytesPerMs === null) return pendingLimitBytes;
      const target = Math.round(drainBytesPerMs * targetQueueMs);
      return Math.max(minPendingLimitBytes, Math.min(pendingLimitBytes, target));
    },

    get drainBytesPerMs() {
      return drainBytesPerMs;
    },

    get stalledDrainMs() {
      return stalledDrainMs;
    },

    get isStalled() {
      return stalledDrainMs >= SYNC_SOCKET_DRAIN_STALL_TIGHTEN_MS;
    },
  };
}

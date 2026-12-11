/**
 * Shared transport resilience for in-app provider and integration sign-ins
 * across Electron desktop and the hosted web client.
 *
 * Switching to another app or browser tab to approve OAuth can suspend timers
 * and drop the WebSocket to the machine running the sign-in. None of those
 * transient transport hiccups mean the host's sign-in failed:
 * - `isTransientSignInError` composes DAEX's canonical transport/host-wake
 *   classifiers and separates transient disconnects from definitive host
 *   refusals (e.g. "no longer running", unsupported action, invalid code).
 * - `useSignInPoll` chains status reads without overlap, pauses while the tab
 *   is hidden, and polls immediately on `visibilitychange` (visible) / `online`.
 * - `retryTransientSignInCall` retries an idempotent code-submit RPC across a
 *   brief reconnect window right after the user switches back from the browser.
 * - `useActiveSignInLock` / `useHasActiveSignIn` keeps Settings' machine page
 *   from replacing an open sign-in sheet with `MachineUnavailableNotice` during
 *   a brief reconnect flicker.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  isMachineNeedsUpdateError,
  isTurnInFlightError,
  isUnavailableOnConnectedHostMessage,
  isUnknownAdeActionMessage,
  isUnsupportedAdeActionError,
  parseCodedErrorMessage,
} from "../../../../shared/codedError";
import {
  isRelayHostOfflineError,
  isRemoteCallNotSentError,
  isRemoteMachineAwayError,
  mayStillBeRunning,
} from "../../../../shared/runtimeErrors";
import { isProjectHostTransportDrop, readHostUnavailableDetails } from "../../../../shared/syncHostRecoveryUi";

const PERMANENT_CODES = new Set([
  "invalid_grant",
  "action_not_callable",
  "action_not_exposed",
  "machine_needs_update",
  "unsupported_action",
  "unpaired",
  "not_found",
  "cancelled",
  "canceled",
]);

const TRANSIENT_CODES = new Set([
  "host_unavailable",
  "not_connected",
  "disconnected",
  "connection_lost_outcome_unknown",
  "restoration_missing",
  "relay_host_offline",
  "timeout",
  "network",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

const PERMANENT_MESSAGE_PATTERN = /no longer running|invalid_grant|cannot manage provider accounts|not paired with|sign-in was cancelled|sign-in was canceled/i;
const TRANSIENT_MESSAGE_PATTERN = /host_unavailable|not connected|connection lost|connection closed|connection reset|reconnecting|disconnected|offline|timed out|\btimeout\b|can['’]t reach|cannot reach|unreachable|failed to fetch|load failed|network ?error|websocket|\bsocket\b|status could not be read from that machine|code could not be sent to that machine/i;

/**
 * True when an error comes from a dropped/reconnecting link, host restart, or
 * network timeout rather than a definitive host refusal of the sign-in.
 */
export function isTransientSignInError(error: unknown): boolean {
  if (!error) return false;
  if (
    isUnsupportedAdeActionError(error)
    || isMachineNeedsUpdateError(error)
    || isTurnInFlightError(error)
  ) {
    return false;
  }
  const parsed = parseCodedErrorMessage(error);
  const code = parsed.code ?? "";
  if (code && PERMANENT_CODES.has(code)) return false;
  if (isUnknownAdeActionMessage(parsed.message) || isUnavailableOnConnectedHostMessage(parsed.message)) {
    return false;
  }
  if (PERMANENT_MESSAGE_PATTERN.test(parsed.message)) return false;
  if (
    readHostUnavailableDetails(error) !== null
    || isProjectHostTransportDrop(error)
    || isRemoteMachineAwayError(error)
    || isRemoteCallNotSentError(error)
    || isRelayHostOfflineError(error)
    || mayStillBeRunning(error)
  ) {
    return true;
  }
  if (code && TRANSIENT_CODES.has(code)) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return TRANSIENT_MESSAGE_PATTERN.test(parsed.message);
}

/** Default backoff waits (ms) when retrying a pasted-code submit during reconnect. */
export const SUBMIT_RECONNECT_WAITS_MS: readonly number[] = [800, 1_500, 2_500, 3_500];

/**
 * Retries `fn` across transient transport failures (such as pasting a code the
 * instant the user switches back from Safari while the WebSocket reconnects).
 */
export async function retryTransientSignInCall<T>(
  fn: () => Promise<T>,
  options?: {
    waitsMs?: readonly number[];
    isCancelled?: () => boolean;
    onRetry?: () => void;
  },
): Promise<T> {
  const waits = options?.waitsMs ?? SUBMIT_RECONNECT_WAITS_MS;
  for (let index = 0; ; index += 1) {
    try {
      return await fn();
    } catch (error) {
      if (index >= waits.length || options?.isCancelled?.() || !isTransientSignInError(error)) {
        throw error;
      }
      options?.onRetry?.();
      const waitMs = waits[index]!;
      if (waitMs > 0) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, waitMs);
        });
      }
      if (options?.isCancelled?.()) throw error;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Active sign-in mount lock (prevents Settings from unmounting an open sign-in
// sheet on a transient `machine.online` reconnect flicker).
// ─────────────────────────────────────────────────────────────────────────────

let activeSignInCount = 0;
const activeSignInListeners = new Set<() => void>();

function notifyActiveSignInListeners(): void {
  for (const listener of activeSignInListeners) listener();
}

function subscribeActiveSignIn(listener: () => void): () => void {
  activeSignInListeners.add(listener);
  return () => {
    activeSignInListeners.delete(listener);
  };
}

function getHasActiveSignIn(): boolean {
  return activeSignInCount > 0;
}

/** Holds the active sign-in mount lock while `active` is true. */
export function useActiveSignInLock(active: boolean): void {
  useEffect(() => {
    if (!active) return undefined;
    activeSignInCount += 1;
    if (activeSignInCount === 1) notifyActiveSignInListeners();
    return () => {
      activeSignInCount = Math.max(0, activeSignInCount - 1);
      if (activeSignInCount === 0) notifyActiveSignInListeners();
    };
  }, [active]);
}

/** True while any Settings sign-in sheet is actively running. */
export function useHasActiveSignIn(): boolean {
  return useSyncExternalStore(subscribeActiveSignIn, getHasActiveSignIn, () => false);
}

/**
 * Polls a live sign-in on `intervalMs` without overlap, pausing while the page
 * is hidden (user switched tabs/apps) and firing immediately when the page
 * becomes visible or comes back online.
 *
 * Returning `false` from `poll` signals a transient reconnect so the next tick
 * uses `reconnectIntervalMs`; returning `true` or `void` uses `intervalMs`.
 */
export function useSignInPoll({
  active,
  intervalMs,
  reconnectIntervalMs = 1_500,
  immediate = false,
  poll,
}: {
  active: boolean;
  intervalMs: number;
  reconnectIntervalMs?: number;
  immediate?: boolean;
  poll: () => Promise<boolean | void> | boolean | void;
}): void {
  const pollRef = useRef(poll);
  pollRef.current = poll;

  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    let inFlight = false;
    let rerunOnSettle = false;

    const clearTimer = () => {
      if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const isHidden = () => typeof document !== "undefined" && document.hidden;

    const schedule = (delayMs: number) => {
      if (cancelled || isHidden()) return;
      clearTimer();
      timer = window.setTimeout(() => {
        timer = null;
        void run();
      }, delayMs);
    };

    const run = async () => {
      if (cancelled || isHidden()) return;
      if (inFlight) {
        rerunOnSettle = true;
        return;
      }
      inFlight = true;
      let healthy = true;
      try {
        const result = await pollRef.current();
        if (result === false) healthy = false;
      } catch {
        healthy = false;
      } finally {
        inFlight = false;
      }
      if (cancelled || isHidden()) return;
      if (rerunOnSettle) {
        rerunOnSettle = false;
        void run();
        return;
      }
      schedule(healthy ? intervalMs : reconnectIntervalMs);
    };

    const wake = () => {
      if (cancelled || isHidden()) return;
      clearTimer();
      void run();
    };

    const onVisibilityChange = () => {
      if (isHidden()) {
        clearTimer();
      } else {
        wake();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", wake);
    }

    if (!isHidden()) {
      if (immediate) void run();
      else schedule(intervalMs);
    }

    return () => {
      cancelled = true;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", wake);
      }
    };
  }, [active, immediate, intervalMs, reconnectIntervalMs]);
}

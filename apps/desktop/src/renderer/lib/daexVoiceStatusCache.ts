import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { useEffect, useState } from "react";
import { DAEX_VOICE_DEFAULT_MODEL } from "../../shared/daexVoiceProtocol";
import type { DaexVoiceStatusResult } from "../../shared/types";

export type DaexVoiceByoVerification = "none" | "live" | "gemini_only";

const CACHE_TTL_MS = 30_000;
/** A failed check asks again a few times by itself; after that, when the person comes back to the window. */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

let failedChecks = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let cached: { value: DaexVoiceStatusResult; fetchedAt: number } | null = null;
let inflight: Promise<DaexVoiceStatusResult | null> | null = null;
let requestSeq = 0;
let subscribedToAccountChanges = false;
const listeners = new Set<(value: DaexVoiceStatusResult | null) => void>();
let byoVerification: { keyHint: string | null; status: DaexVoiceByoVerification } = {
  keyHint: null,
  status: "none",
};
let byoVerificationEpoch = 0;
const byoVerificationListeners = new Set<(status: DaexVoiceByoVerification) => void>();

function notify(value: DaexVoiceStatusResult | null): void {
  for (const listener of listeners) listener(value);
}

function notifyByoVerification(status: DaexVoiceByoVerification): void {
  for (const listener of byoVerificationListeners) listener(status);
}

function reconcileByoVerificationWithStatus(
  status: DaexVoiceStatusResult,
  prevKeyHint: string | null = null,
): void {
  const hintChanged = (byoVerification.keyHint !== null && byoVerification.keyHint !== status.byoKeyHint)
    || (prevKeyHint !== null && prevKeyHint !== status.byoKeyHint);
  if (!status.hasByoKey || hintChanged) {
    byoVerificationEpoch += 1;
    if (byoVerification.status !== "none" || byoVerification.keyHint !== null) {
      byoVerification = { keyHint: null, status: "none" };
      notifyByoVerification("none");
    }
  }
}

/** Starts a verification token so older in-flight checks cannot overwrite a newer save/check. */
export function beginDaexVoiceByoVerification(): number {
  byoVerificationEpoch += 1;
  return byoVerificationEpoch;
}

export function setDaexVoiceByoVerification(
  status: DaexVoiceByoVerification,
  keyHint?: string | null,
  expectedEpoch?: number,
): void {
  if (expectedEpoch !== undefined && expectedEpoch !== byoVerificationEpoch) return;
  if (expectedEpoch !== undefined && status !== "none" && cached?.value) {
    if (!cached.value.hasByoKey || (keyHint != null && cached.value.byoKeyHint !== keyHint)) return;
  }
  const nextHint = status === "none" ? null : (keyHint ?? cached?.value.byoKeyHint ?? null);
  byoVerification = { keyHint: nextHint, status };
  notifyByoVerification(status);
}

export function useDaexVoiceByoVerification(): DaexVoiceByoVerification {
  const [status, setStatus] = useState<DaexVoiceByoVerification>(() => byoVerification.status);
  useEffect(() => {
    byoVerificationListeners.add(setStatus);
    setStatus(byoVerification.status);
    return () => {
      byoVerificationListeners.delete(setStatus);
    };
  }, []);
  return status;
}

function ensureAccountChangeSubscription(): void {
  if (subscribedToAccountChanges || typeof window === "undefined") return;
  subscribedToAccountChanges = true;
  // Refresh voice eligibility immediately when the user signs in/out or upgrades plan.
  window.ade?.cloud?.onStatusChanged?.(() => invalidateDaexVoiceStatus());
  window.addEventListener("focus", recheckIfUnsettled);
  window.addEventListener("online", recheckIfUnsettled);
}

/** Asks again after a failed check, or when a daily limit may be over. A good answer is left alone. */
function recheckIfUnsettled(): void {
  if (!listeners.size || (cached && cached.fetchedAt > 0 && !cached.value.capped)) return;
  failedChecks = 0;
  void refreshDaexVoiceStatus(false);
}

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function retryAfterFailedCheck(): void {
  const delay = RETRY_DELAYS_MS[failedChecks];
  if (retryTimer || delay === undefined || !listeners.size) return;
  failedChecks += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (listeners.size) void refreshDaexVoiceStatus(true);
  }, delay);
}

export function peekDaexVoiceStatus(): DaexVoiceStatusResult | null {
  return cached?.value ?? null;
}

export function isDaexVoiceReady(status: DaexVoiceStatusResult | null | undefined): boolean {
  if (!status) return false;
  if (status.hasByoKey) return true;
  return status.signedIn && status.eligible && status.configured && !status.capped;
}

export async function refreshDaexVoiceStatus(force = false): Promise<DaexVoiceStatusResult | null> {
  const api = window.ade?.voice?.getStatus;
  if (!api) return null;
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.value;
  }
  if (!force && inflight) return inflight;
  const seq = ++requestSeq;
  const task = api({ forceRefresh: force })
    .then((result) => {
      if (seq !== requestSeq) return cached?.value ?? null;
      const previous = cached?.value ?? null;
      // A failed check keeps the last plan this account was told. The Gemini key is local, so it is always current.
      const value = result.unknown && previous?.signedIn && !previous.unknown
        ? { ...previous, hasByoKey: result.hasByoKey, byoKeyHint: result.byoKeyHint }
        : result;
      cached = { value, fetchedAt: result.unknown ? 0 : Date.now() };
      if (result.unknown) {
        retryAfterFailedCheck();
      } else {
        failedChecks = 0;
        clearRetry();
      }
      reconcileByoVerificationWithStatus(value, previous?.byoKeyHint ?? null);
      notify(value);
      return value;
    })
    .catch(() => {
      if (seq === requestSeq) retryAfterFailedCheck();
      return cached?.value ?? null;
    })
    .finally(() => {
      if (inflight === task) inflight = null;
    });
  inflight = task;
  return task;
}

registerAccountOwnedCache("daexVoice", () => {
  requestSeq += 1;
  cached = null;
  inflight = null;
  failedChecks = 0;
  clearRetry();
  notify(null);
  if (listeners.size) void refreshDaexVoiceStatus(true);
});

export function invalidateDaexVoiceStatus(): void {
  if (cached) cached.fetchedAt = 0;
  void refreshDaexVoiceStatus(true);
}

/**
 * Applies a known BYO key save/removal result immediately to all mounted
 * subscribers, invalidating any earlier in-flight status read, then refreshes
 * plan and server status in the background.
 */
export function patchDaexVoiceByoStatus(
  patch: {
    hasByoKey: boolean;
    byoKeyHint: string | null;
  },
  verification?: DaexVoiceByoVerification,
): void {
  requestSeq += 1;
  const base: DaexVoiceStatusResult = cached?.value ?? {
    signedIn: false,
    eligible: false,
    planId: "free",
    configured: false,
    capped: false,
    hasByoKey: false,
    byoKeyHint: null,
    model: DAEX_VOICE_DEFAULT_MODEL,
  };
  const next: DaexVoiceStatusResult = {
    ...base,
    hasByoKey: patch.hasByoKey,
    byoKeyHint: patch.byoKeyHint,
  };
  cached = { value: next, fetchedAt: Date.now() };
  byoVerificationEpoch += 1;
  if (verification !== undefined) {
    setDaexVoiceByoVerification(verification, patch.byoKeyHint);
  } else {
    reconcileByoVerificationWithStatus(next);
  }
  notify(next);
  void refreshDaexVoiceStatus(true);
}

/** Whether the first status read still runs: until it ends, a null status says nothing about the plan. */
export function useDaexVoiceStatusPending(): boolean {
  const [pending, setPending] = useState(() => !cached && Boolean(window.ade?.voice?.getStatus));
  useEffect(() => {
    if (!pending) return undefined;
    let cancelled = false;
    void refreshDaexVoiceStatus(false).then(() => {
      if (!cancelled) setPending(false);
    });
    return () => {
      cancelled = true;
    };
  }, [pending]);
  return pending;
}

/** Shared, cache-backed hook for DAEX Voice eligibility & BYO key state. */
export function useDaexVoiceStatus(enabled: boolean): DaexVoiceStatusResult | null {
  const [status, setStatus] = useState<DaexVoiceStatusResult | null>(() => cached?.value ?? null);
  useEffect(() => {
    if (!enabled || !window.ade?.voice?.getStatus) return;
    ensureAccountChangeSubscription();
    listeners.add(setStatus);
    void refreshDaexVoiceStatus(false).then((next) => {
      if (next) setStatus(next);
    });
    return () => {
      listeners.delete(setStatus);
    };
  }, [enabled]);
  return enabled ? status : null;
}

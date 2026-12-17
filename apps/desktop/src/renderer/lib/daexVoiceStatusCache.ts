import { useEffect, useState } from "react";
import { DAEX_VOICE_DEFAULT_MODEL } from "../../shared/daexVoiceProtocol";
import type { DaexVoiceStatusResult } from "../../shared/types";

const CACHE_TTL_MS = 30_000;

let cached: { value: DaexVoiceStatusResult; fetchedAt: number } | null = null;
let inflight: Promise<DaexVoiceStatusResult | null> | null = null;
let requestSeq = 0;
let subscribedToAccountChanges = false;
const listeners = new Set<(value: DaexVoiceStatusResult | null) => void>();

function notify(value: DaexVoiceStatusResult | null): void {
  for (const listener of listeners) listener(value);
}

function ensureAccountChangeSubscription(): void {
  if (subscribedToAccountChanges || typeof window === "undefined") return;
  subscribedToAccountChanges = true;
  // Refresh voice eligibility immediately when the user signs in/out or upgrades plan.
  window.ade?.cloud?.onStatusChanged?.(() => invalidateDaexVoiceStatus());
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
      if (seq !== requestSeq) return cached?.value ?? result;
      cached = { value: result, fetchedAt: Date.now() };
      notify(result);
      return result;
    })
    .catch(() => cached?.value ?? null)
    .finally(() => {
      if (inflight === task) inflight = null;
    });
  inflight = task;
  return task;
}

export function invalidateDaexVoiceStatus(): void {
  cached = null;
  void refreshDaexVoiceStatus(true);
}

/**
 * Applies a known BYO key save/removal result immediately to all mounted
 * subscribers, invalidating any earlier in-flight status read, then refreshes
 * plan and server status in the background.
 */
export function patchDaexVoiceByoStatus(patch: {
  hasByoKey: boolean;
  byoKeyHint: string | null;
}): void {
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
  notify(next);
  void refreshDaexVoiceStatus(true);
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

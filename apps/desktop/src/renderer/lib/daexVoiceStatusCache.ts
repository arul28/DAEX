import { useEffect, useState } from "react";
import type { DaexVoiceStatusResult } from "../../shared/types";

const CACHE_TTL_MS = 30_000;

let cached: { value: DaexVoiceStatusResult; fetchedAt: number } | null = null;
let inflight: Promise<DaexVoiceStatusResult | null> | null = null;
const listeners = new Set<(value: DaexVoiceStatusResult | null) => void>();

function notify(value: DaexVoiceStatusResult | null): void {
  for (const listener of listeners) listener(value);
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
  inflight = api({ forceRefresh: force })
    .then((result) => {
      cached = { value: result, fetchedAt: Date.now() };
      notify(result);
      return result;
    })
    .catch(() => cached?.value ?? null)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function invalidateDaexVoiceStatus(): void {
  cached = null;
  void refreshDaexVoiceStatus(true);
}

/** Shared, cache-backed hook for DAEX Voice eligibility & BYO key state. */
export function useDaexVoiceStatus(enabled: boolean): DaexVoiceStatusResult | null {
  const [status, setStatus] = useState<DaexVoiceStatusResult | null>(() => cached?.value ?? null);
  useEffect(() => {
    if (!enabled || !window.ade?.voice?.getStatus) return;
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

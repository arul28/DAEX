// ---------------------------------------------------------------------------
// "This machine is going away" (sleep, quit, drain, cloud rest), shared across
// desktop, web client, iOS, and brain.
//
// A machine that knows it is about to sleep, stop, drain, or rest on DAEX Cloud
// broadcasts `goingAway` on `host_health` (and `hello_ok.hostHealth`) so every
// connected peer learns in one RTT instead of waiting 22-30 s for silent-link
// detection to time out.
// ---------------------------------------------------------------------------

import type { RemoteRuntimeHostGoingAway } from "./types/remoteRuntime";
import type { SyncHostGoingAway, SyncHostGoingAwayReason, SyncHostHealth } from "./types/sync";

export type { SyncHostGoingAwayReason };

/** How long a going-away notice remains valid before failing closed (cancelled sleep/stop). */
export const HOST_GOING_AWAY_EXPIRY_MS = 60_000;

const VALID_REASONS: ReadonlySet<string> = new Set<SyncHostGoingAwayReason>([
  "sleep",
  "quit",
  "drain",
  "cloud_rest",
]);

export function parseHostGoingAwayReason(value: unknown): SyncHostGoingAwayReason | null {
  return typeof value === "string" && VALID_REASONS.has(value)
    ? (value as SyncHostGoingAwayReason)
    : null;
}

/** Converts a wire `host_health.goingAway` (host-relative age) to local clock. */
export function hostGoingAwayFromHealth(
  health: Pick<SyncHostHealth, "goingAway"> | null | undefined,
  nowMs: number = Date.now(),
): RemoteRuntimeHostGoingAway | null {
  const raw: SyncHostGoingAway | null | undefined = health?.goingAway;
  if (!raw || typeof raw !== "object") return null;
  const reason = parseHostGoingAwayReason(raw.reason);
  if (!reason) return null;
  const ageMs = typeof raw.startedAgoMs === "number" && Number.isFinite(raw.startedAgoMs)
    ? Math.max(0, Math.min(HOST_GOING_AWAY_EXPIRY_MS, Math.floor(raw.startedAgoMs)))
    : 0;
  if (ageMs >= HOST_GOING_AWAY_EXPIRY_MS) return null;
  return {
    reason,
    startedAt: nowMs - ageMs,
  };
}

/** Stable key for deduplicating live `host_health.goingAway` pushes. */
export function hostGoingAwayChangeKey(value: RemoteRuntimeHostGoingAway | null | undefined): string | null {
  if (!value) return null;
  return `${value.reason}:${Math.floor(value.startedAt / 1_000)}`;
}

/** Plain-language sentence for a machine that announced its departure. */
export function describeHostGoingAway(machineName: string, reason: SyncHostGoingAwayReason): string {
  switch (reason) {
    case "sleep":
      return `${machineName} went to sleep.`;
    case "cloud_rest":
      return `${machineName} went to sleep while idle.`;
    case "drain":
      return `${machineName} is restarting.`;
    case "quit":
      return `${machineName} stopped.`;
  }
}

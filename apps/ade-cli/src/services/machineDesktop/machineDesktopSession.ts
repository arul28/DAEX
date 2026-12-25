/**
 * Machine Desktop: one session's record, and what a client sees of it. Pure:
 * `machineDesktopHost.ts` owns the sessions and every change of their state.
 */
import type { MacDesktopDisplay, MacDesktopLeaseState } from "../../../../desktop/src/shared/types/macDesktop";
import type { SyncMacDesktopStreamEndedPayload, SyncMacDesktopStreamSubscribeResult } from "../../../../desktop/src/shared/types/sync";
import type {
  MachineDesktopEndedReason,
  MachineDesktopKind,
  MachineDesktopLease,
  MachineDesktopPhysicalTarget,
  MachineDesktopSession,
  MachineDesktopSessionState,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { finite, holderPrefix, type MachineDesktopCaller } from "./machineDesktopInput";

export type SessionLease = { holderId: string; label: string | null; expiresAtMs: number };

export type SessionRecord = {
  id: string;
  kind: MachineDesktopKind;
  label: string;
  state: MachineDesktopSessionState;
  createdAtMs: number;
  startedByDeviceId: string | null;
  lastActivityMs: number;
  display: { width: number; height: number; scale: number | null; origin: { x: number; y: number } } | null;
  lease: SessionLease | null;
  /** key `${connectionId}\n${subscriptionId}` */
  subscriptions: Map<string, { connectionId: string; subscriptionId: string; result: SyncMacDesktopStreamSubscribeResult }>;
  endedReason?: MachineDesktopEndedReason;
  error?: string | null;
  /** Physical only. */
  target?: MachineDesktopPhysicalTarget & { name: string | null };
  locked?: boolean;
  /** Physical only: the helper ended while the start was still under way. */
  endedWhileStarting?: { reason: MachineDesktopEndedReason; message: string | null };
  /** Private Mac only: a `mouseDown` by this holder has had no `mouseUp` yet. */
  heldBy?: string | null;
};

export const leaseLiveAt = (lease: SessionLease | null, atMs: number): lease is SessionLease =>
  Boolean(lease && lease.expiresAtMs > atMs);

export function sessionDisplay(display: MacDesktopDisplay | null): SessionRecord["display"] {
  return display
    ? {
        width: display.width,
        height: display.height,
        scale: finite(display.scale),
        origin: { x: display.origin?.x ?? 0, y: display.origin?.y ?? 0 },
      }
    : null;
}

/** The session as this caller sees it. */
export function sessionView(
  session: SessionRecord,
  caller: MachineDesktopCaller,
  host: {
    platform: NodeJS.Platform;
    now: number;
    idleTimeoutMs: number;
    /** Asked only for a physical session. */
    physicalViewOnly: () => boolean;
    /** Asked only for a physical session. */
    physicalDisplayMode?: () => "virtual" | "shared" | undefined;
  },
): MachineDesktopSession {
  const live = leaseLiveAt(session.lease, host.now) ? session.lease : null;
  const idle = session.state === "running" && session.subscriptions.size === 0 && !live;
  const displayMode = session.kind === "physical" ? host.physicalDisplayMode?.() : undefined;
  return {
    sessionId: session.id,
    kind: session.kind,
    label: session.label,
    platform: host.platform,
    state: session.state,
    display: session.display
      ? { width: session.display.width, height: session.display.height, scale: session.display.scale }
      : null,
    createdAt: new Date(session.createdAtMs).toISOString(),
    startedByYou: Boolean(caller.deviceId && session.startedByDeviceId === caller.deviceId),
    controller: {
      held: Boolean(live),
      byYou: Boolean(live && live.holderId.startsWith(holderPrefix(caller.connectionId))),
      label: live?.label ?? null,
      expiresAt: live ? new Date(live.expiresAtMs).toISOString() : null,
    },
    viewers: session.subscriptions.size,
    idleExpiresAt: idle ? new Date(session.lastActivityMs + host.idleTimeoutMs).toISOString() : null,
    ...(session.endedReason ? { endedReason: session.endedReason } : {}),
    ...(session.error ? { error: session.error } : {}),
    ...(session.kind === "physical"
      ? {
          target: session.target,
          viewOnly: host.physicalViewOnly(),
          locked: session.locked === true,
          ...(displayMode ? { displayMode } : {}),
        }
      : {}),
  };
}

/**
 * A stream that ends because its session ended says why, not "unsubscribed"
 * or "display_destroyed": a viewer then shows "turned off at the computer" or
 * "the window closed" (`revoked`, `target_lost`) instead of a blank stop.
 */
export function streamEndedFor(session: SessionRecord, payload: SyncMacDesktopStreamEndedPayload): SyncMacDesktopStreamEndedPayload {
  if (session.state !== "ended" && session.state !== "stopping") return payload;
  if (payload.reason !== "unsubscribed" && payload.reason !== "display_destroyed" && payload.reason !== "stopped") return payload;
  const why = session.endedReason;
  const reason = why === "revoked" || why === "target_lost"
    ? why
    : why === "display_lost" ? "display_destroyed" : why === "error" ? "error" : "stopped";
  // Only an abnormal end carries the session's error (not, say, an app that failed to open earlier).
  const message = (reason === "stopped" ? null : session.error) ?? payload.message;
  // `revoked` and `target_lost` are Machine Desktop's own; the lane stream never sends them.
  return {
    subscriptionId: payload.subscriptionId,
    reason: reason as SyncMacDesktopStreamEndedPayload["reason"],
    ...(message ? { message } : {}),
  };
}

export const leaseView = (lease: MacDesktopLeaseState | null, holderId: string): MachineDesktopLease | null =>
  lease
    ? { holderIsYou: lease.holderId === holderId, label: lease.holderLabel ?? null, expiresAt: lease.expiresAt ?? null }
    : null;

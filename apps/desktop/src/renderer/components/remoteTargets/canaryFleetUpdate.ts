import type { UpdateImpact } from "../../../shared/types";
import { machineUpdateDisconnectMaskMs } from "../../../shared/machineUpdating";
import {
  describeMachineUpdateAttempt,
  machineMatchesUpdateTarget,
  MACHINE_UPDATE_DOWNLOAD_GRACE_MS,
  MACHINE_UPDATE_OLD_BRAIN_SETTLE_MS,
  type MachineUpdateAttempt,
} from "./machineUpdateStatus";
import type { ConnectedMachine, MachineUpdateTarget } from "./remoteMachineModel";

// ---------------------------------------------------------------------------
// Canary-first "Update all": one machine updates first, and the rest wait
// until it is back and healthy on its target version. A release that breaks
// a machine then breaks one, not the whole fleet at once.
//
// Pure orchestration: the update call, the machine's live state and the clock
// are handed in, so the rules here are the same for every caller (Settings,
// Every machine, this computer's install dialog) and every platform.
// ---------------------------------------------------------------------------

/** Never shorter than this for an install, on any platform. */
export const CANARY_MIN_INSTALL_TIMEOUT_MS = 120_000;
/** Past the platform's "still updating" window, how long a slow reconnect may take. */
const CANARY_RECONNECT_SLACK_MS = 30_000;

export type CanaryCandidate = MachineUpdateTarget & { impact?: UpdateImpact | null };

/** How a machine looks right now, connected or not. */
export type CanaryView = Pick<ConnectedMachine, "version" | "track" | "appTrack" | "hostStartedAt" | "hostUpdateBlock"> & {
  connected: boolean;
};

export type CanaryVerdict =
  | { kind: "healthy" }
  | { kind: "failed"; reason: string }
  | { kind: "timeout"; reason: string }
  | { kind: "cancelled" };

export type CanaryFleetOutcome = "single" | "completed" | "canary_failed" | "canary_timeout" | "cancelled";

export type CanaryFleetResult<T extends CanaryCandidate> = {
  outcome: CanaryFleetOutcome;
  /** The machine updated first; null when only one machine was asked. */
  canary: T | null;
  /** Every machine that was sent an update (or found already current), with its outcome. */
  results: Array<{ machine: T; attempt: MachineUpdateAttempt }>;
  /** Machines left untouched because the canary did not come back healthy (or the rest was cancelled). */
  untouched: T[];
  /** Plain words for why the rollout stopped; null when it did not. */
  reason: string | null;
};

export type CanaryFleetDeps<T extends CanaryCandidate> = {
  /** Sends one machine its update (or finds it already current) and records the attempt. */
  update: (machine: T) => Promise<MachineUpdateAttempt>;
  /** Waits until the canary is back healthy on its target, failed, timed out, or cancelled. */
  waitForHealthy: (machine: T, attempt: MachineUpdateAttempt, signal: AbortSignal) => Promise<CanaryVerdict>;
  /** The rollout moved on: the canary is being sent, being verified, or the wait is over. */
  onPhase?: (phase: "updating" | "verifying" | "done", canary: T, waiting: readonly T[]) => void;
};

/** Work an update would stop there; null when the machine could not say. */
function impactWeight(impact: UpdateImpact | null | undefined): number | null {
  if (!impact || !impact.checked || impact.busyWithoutDetail) return null;
  return impact.chats.length * 100
    + (impact.unsavedEditors ?? 0) * 50
    + (impact.voiceDictationActive ? 50 : 0)
    + impact.cliSessions * 10
    + impact.terminals;
}

/**
 * The machine to update first: the one an update would interrupt least.
 * Known-idle beats known-busy beats unknown; a machine with no compatibility
 * warning beats one with; then name and id, so the pick is stable for the
 * same list. Returns null for an empty list.
 */
export function selectCanaryMachine<T extends CanaryCandidate>(machines: readonly T[]): T | null {
  let best: T | null = null;
  let bestKey: [number, number, string, string] | null = null;
  for (const machine of machines) {
    const weight = impactWeight(machine.impact);
    const key: [number, number, string, string] = [
      weight ?? Number.MAX_SAFE_INTEGER,
      machine.hasCompatibilityWarning ? 1 : 0,
      machine.name.toLocaleLowerCase(),
      machine.id,
    ];
    if (!bestKey || compareKeys(key, bestKey) < 0) {
      best = machine;
      bestKey = key;
    }
  }
  return best;
}

function compareKeys(a: [number, number, string, string], b: [number, number, string, string]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  if (a[3] !== b[3]) return a[3] < b[3] ? -1 : 1;
  return 0;
}

/**
 * How long the canary may take to come back. An install gets its platform's
 * "still updating" window plus a reconnect, never under two minutes (Windows
 * replaces the whole app folder and gets longer); a download first gets the
 * download grace every update card already uses.
 */
export function canaryTimeoutMs(attempt: MachineUpdateAttempt, platformOrArch?: string | null): number {
  if (attempt.downloading) return MACHINE_UPDATE_DOWNLOAD_GRACE_MS;
  return Math.max(CANARY_MIN_INSTALL_TIMEOUT_MS, machineUpdateDisconnectMaskMs(platformOrArch) + CANARY_RECONNECT_SLACK_MS);
}

/**
 * Where the canary stands against its own target. `pending` until it lands
 * or fails; the update cards' own rule (`describeMachineUpdateAttempt`) says
 * when a machine that came back on the old version has failed.
 */
export function judgeCanary(
  attempt: MachineUpdateAttempt,
  targetVersion: string | null,
  view: CanaryView | null,
  nowMs: number,
): { kind: "healthy" } | { kind: "failed"; reason: string } | { kind: "pending" } {
  if (!attempt.ok) return { kind: "failed", reason: attempt.message };
  const expected = attempt.pendingVersion ?? targetVersion;
  // Nothing to compare against: the host took the call and named no version.
  if (!expected) return { kind: "healthy" };
  if (view?.connected && machineMatchesUpdateTarget(view, expected)) return { kind: "healthy" };
  if (!view) return { kind: "pending" };
  if (attempt.pendingVersion) {
    const status = describeMachineUpdateAttempt(attempt, view, nowMs);
    if (!status.inFlight && !status.ok) return { kind: "failed", reason: status.message };
    return { kind: "pending" };
  }
  // The host replied "ok" with nothing in flight, yet the machine is not on
  // its target: the update did not happen.
  if (view.connected) {
    return { kind: "failed", reason: `Still on ${view.version ?? "an older version"}, not ${expected}.` };
  }
  return { kind: "pending" };
}

export type WaitForCanaryArgs = {
  attempt: MachineUpdateAttempt;
  targetVersion: string | null;
  /** Calls back with the canary's view on every change; returns the unsubscribe. */
  subscribe: (onView: (view: CanaryView | null) => void) => () => void;
  /** One fresh read, so a change before the subscription is not missed. */
  read: () => Promise<CanaryView | null>;
  timeoutMs: number;
  /** Plain words for a timeout. */
  timeoutReason: string;
  signal?: AbortSignal;
  now?: () => number;
};

/**
 * Waits on the canary's own state changes, not a poll. One timer for the
 * timeout, and at most one more for the moment a brain that came back on the
 * old version has stayed up long enough to call the install failed (nothing
 * else changes then). Every listener and timer is gone when it settles.
 */
export function waitForCanaryHealthy(args: WaitForCanaryArgs): Promise<CanaryVerdict> {
  const now = args.now ?? Date.now;
  return new Promise<CanaryVerdict>((resolve) => {
    if (args.signal?.aborted) {
      resolve({ kind: "cancelled" });
      return;
    }
    let settled = false;
    let lastView: CanaryView | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    const finish = (verdict: CanaryVerdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (settleTimer) clearTimeout(settleTimer);
      unsubscribe?.();
      args.signal?.removeEventListener("abort", onAbort);
      resolve(verdict);
    };
    const onAbort = () => finish({ kind: "cancelled" });
    const evaluate = (view: CanaryView | null) => {
      if (settled) return;
      lastView = view;
      const verdict = judgeCanary(args.attempt, args.targetVersion, view, now());
      if (verdict.kind !== "pending") {
        finish(verdict);
        return;
      }
      // Came back on the old version: look again when the settle window ends.
      const startedAt = view?.connected ? view.hostStartedAt ?? null : null;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      if (startedAt != null && startedAt > args.attempt.startedAtMs) {
        const dueMs = startedAt + MACHINE_UPDATE_OLD_BRAIN_SETTLE_MS - now();
        settleTimer = setTimeout(() => evaluate(lastView), Math.max(0, dueMs) + 50);
      }
    };
    const timeoutTimer = setTimeout(() => {
      // One last look: a change that landed with the timer still counts.
      const verdict = judgeCanary(args.attempt, args.targetVersion, lastView, now());
      if (verdict.kind === "pending") finish({ kind: "timeout", reason: args.timeoutReason });
      else finish(verdict);
    }, args.timeoutMs);
    args.signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = args.subscribe(evaluate);
    if (settled) {
      unsubscribe();
      return;
    }
    void args.read().then((view) => evaluate(view), () => undefined);
  });
}

/**
 * Updates `machines`. One machine: sent at once, as before. Two or more: the
 * lowest-impact one goes first (`selectCanaryMachine`); the rest are sent in
 * parallel only once it is back healthy on its own target. A failed call, a
 * rollback, a timeout or a cancel leaves every other machine untouched.
 * Cancelling never interrupts the canary already sent.
 */
export async function runCanaryFleetUpdate<T extends CanaryCandidate>(
  machines: readonly T[],
  deps: CanaryFleetDeps<T>,
  options: { signal?: AbortSignal } = {},
): Promise<CanaryFleetResult<T>> {
  if (machines.length <= 1) {
    const results = await Promise.all(machines.map(async (machine) => ({ machine, attempt: await deps.update(machine) })));
    return { outcome: "single", canary: null, results, untouched: [], reason: null };
  }
  const canary = selectCanaryMachine(machines)!;
  const rest = machines.filter((machine) => machine !== canary);
  const signal = options.signal ?? new AbortController().signal;
  const stop = (outcome: CanaryFleetOutcome, reason: string | null, results: CanaryFleetResult<T>["results"]): CanaryFleetResult<T> => {
    deps.onPhase?.("done", canary, rest);
    return { outcome, canary, results, untouched: rest, reason };
  };

  deps.onPhase?.("updating", canary, rest);
  let attempt: MachineUpdateAttempt;
  try {
    attempt = await deps.update(canary);
  } catch (error) {
    deps.onPhase?.("done", canary, rest);
    throw error;
  }
  const canaryResult = [{ machine: canary, attempt }];
  if (!attempt.ok) return stop("canary_failed", attempt.message, canaryResult);
  if (signal.aborted) return stop("cancelled", null, canaryResult);

  deps.onPhase?.("verifying", canary, rest);
  let verdict: CanaryVerdict;
  try {
    verdict = await deps.waitForHealthy(canary, attempt, signal);
  } catch (error) {
    deps.onPhase?.("done", canary, rest);
    throw error;
  }
  if (verdict.kind === "cancelled") return stop("cancelled", null, canaryResult);
  if (verdict.kind === "failed") return stop("canary_failed", verdict.reason, canaryResult);
  if (verdict.kind === "timeout") return stop("canary_timeout", verdict.reason, canaryResult);
  // Cancelled while the verdict was landing: the rest still waits.
  if (signal.aborted) return stop("cancelled", null, canaryResult);

  deps.onPhase?.("done", canary, rest);
  const restResults = await Promise.all(rest.map(async (machine) => ({ machine, attempt: await deps.update(machine) })));
  return { outcome: "completed", canary, results: [...canaryResult, ...restResults], untouched: [], reason: null };
}

/**
 * "Update remaining anyway" after the canary stopped the rollout: only the
 * machines it left untouched are sent, in parallel. The canary is not sent
 * again; "Try again" does that.
 */
export async function continueAfterCanaryFailure<T extends CanaryCandidate>(
  stopped: Pick<CanaryFleetResult<T>, "untouched">,
  deps: Pick<CanaryFleetDeps<T>, "update">,
): Promise<Array<{ machine: T; attempt: MachineUpdateAttempt }>> {
  return await Promise.all(stopped.untouched.map(async (machine) => ({ machine, attempt: await deps.update(machine) })));
}

import type { UpdateImpact } from "../../../shared/types";
import { MACHINE_UPDATE_DOWNLOAD_GRACE_MS, machineUpdateDisconnectMaskMs } from "../../../shared/machineUpdating";
import {
  describeMachineUpdateAttempt,
  machineMatchesUpdateTarget,
  MACHINE_UPDATE_OLD_BRAIN_SETTLE_MS,
  machineUpdateGraceMs,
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
const CANARY_MIN_INSTALL_TIMEOUT_MS = 120_000;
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

type Sent<T> = Array<{ machine: T; attempt: MachineUpdateAttempt }>;

/**
 * How a run ended. `results`: every machine sent an update (or found already
 * current). `untouched`: machines never sent anything because the canary did
 * not come back healthy, or the rest was cancelled.
 */
export type CanaryFleetResult<T extends CanaryCandidate> =
  | { outcome: "single"; results: Sent<T> }
  | { outcome: "completed"; canary: T; results: Sent<T>; untouched: [] }
  | { outcome: "cancelled"; canary: T; results: Sent<T>; untouched: T[] }
  | { outcome: "canary_failed" | "canary_timeout"; canary: T; results: Sent<T>; untouched: T[]; reason: string };

export type CanaryFleetOutcome = CanaryFleetResult<CanaryCandidate>["outcome"];

/** A run the canary stopped: the rest is untouched and the person decides what next. */
export type StoppedCanaryFleetResult<T extends CanaryCandidate> = Extract<CanaryFleetResult<T>, { reason: string }>;

export function isStoppedByCanary<T extends CanaryCandidate>(result: CanaryFleetResult<T>): result is StoppedCanaryFleetResult<T> {
  return result.outcome === "canary_failed" || result.outcome === "canary_timeout";
}

export type CanaryFleetDeps<T extends CanaryCandidate> = {
  /** Sends one machine its update (or finds it already current) and records the attempt. */
  update: (machine: T) => Promise<MachineUpdateAttempt>;
  /** Waits until the canary is back healthy on its target, failed, timed out, or cancelled. */
  waitForHealthy: (machine: T, attempt: MachineUpdateAttempt, signal: AbortSignal) => Promise<CanaryVerdict>;
  /**
   * The rollout moved on: the canary is being sent, being verified, or the
   * wait is over. On "done", `released` says the rest is about to be sent
   * (the canary came back healthy), so the caller can keep them reserved
   * until each send claims its machine.
   */
  onPhase?: (phase: "updating" | "verifying" | "done", canary: T, waiting: readonly T[], released?: boolean) => void;
};

/** Work an update would stop there; null when the machine could not say. */
function impactWeight(impact: UpdateImpact | null | undefined): number | null {
  if (!impact || !impact.checked || impact.busyWithoutDetail) return null;
  return impact.chats.length * 100
    + (impact.unsavedEditors ?? 0) * 50
    + (impact.voiceDictationActive ? 50 : 0)
    + (impact.voiceCallActive ? 50 : 0)
    + impact.cliSessions * 10
    + impact.terminals;
}

/** Plain code-unit order: stable across locales, unlike `localeCompare`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The machine to update first: the one an update would interrupt least.
 * Known-idle beats known-busy beats unknown; a machine with no compatibility
 * warning beats one with; then name and id, so the pick is stable for the
 * same list. Returns null for an empty list.
 */
function selectCanaryMachine<T extends CanaryCandidate>(machines: readonly T[]): T | null {
  const weight = (machine: T) => impactWeight(machine.impact) ?? Number.MAX_SAFE_INTEGER;
  const warned = (machine: T) => (machine.hasCompatibilityWarning ? 1 : 0);
  const order = (a: T, b: T) => (weight(a) - weight(b))
    || (warned(a) - warned(b))
    || compareText(a.name.toLocaleLowerCase(), b.name.toLocaleLowerCase())
    || compareText(a.id, b.id);
  return machines.reduce<T | null>((best, machine) => (!best || order(machine, best) < 0 ? machine : best), null);
}

/** How far before the attempt's own grace ends the wait gives up, so it reads as a timeout. */
const CANARY_GRACE_MARGIN_MS = 5_000;

/**
 * How long the canary may take to come back. An install gets its platform's
 * "still updating" window plus a reconnect, never under two minutes (Windows
 * replaces the whole app folder and gets longer); a download first gets the
 * download grace every update card already uses. Never past the attempt's own
 * grace (counted from when it was sent): past it the attempt reads as failed,
 * and a timeout must stay a timeout, so "Try again" waits on an install that
 * may still be landing instead of sending it again.
 */
export function canaryTimeoutMs(attempt: MachineUpdateAttempt, platformOrArch: string | null | undefined, nowMs: number): number {
  const base = attempt.downloading
    ? MACHINE_UPDATE_DOWNLOAD_GRACE_MS
    : Math.max(CANARY_MIN_INSTALL_TIMEOUT_MS, machineUpdateDisconnectMaskMs(platformOrArch) + CANARY_RECONNECT_SLACK_MS);
  const graceLeft = attempt.startedAtMs + machineUpdateGraceMs(attempt) - nowMs - CANARY_GRACE_MARGIN_MS;
  // No floor: with no safe wait left the last look runs now, inside the
  // grace margin, so it still reads as a timeout rather than a failure.
  return Math.max(0, Math.min(base, graceLeft));
}

/**
 * Where the canary stands against its own target. `pending` until it lands
 * or fails; the update cards' own rule (`describeMachineUpdateAttempt`) says
 * when a machine that came back on the old version has failed.
 */
function judgeCanary(
  attempt: MachineUpdateAttempt,
  targetVersion: string | null,
  view: CanaryView | null,
  nowMs: number,
): Extract<CanaryVerdict, { kind: "healthy" | "failed" }> | { kind: "pending" } {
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

type WaitForCanaryArgs = {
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
    // A change event is newer than the first read, whenever the read lands.
    let changed = false;
    unsubscribe = args.subscribe((view) => {
      changed = true;
      evaluate(view);
    });
    if (settled) {
      unsubscribe();
      return;
    }
    void args.read().then((view) => {
      if (!changed) evaluate(view);
    }, () => undefined);
  });
}

async function sendAll<T extends CanaryCandidate>(machines: readonly T[], update: (machine: T) => Promise<MachineUpdateAttempt>): Promise<Sent<T>> {
  return await Promise.all(machines.map(async (machine) => ({ machine, attempt: await update(machine) })));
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
  const canary = machines.length > 1 ? selectCanaryMachine(machines) : null;
  if (!canary) return { outcome: "single", results: await sendAll(machines, deps.update) };
  const rest = machines.filter((machine) => machine !== canary);
  const signal = options.signal ?? new AbortController().signal;

  let released = false;
  const step = await (async (): Promise<{ attempt: MachineUpdateAttempt; verdict: CanaryVerdict }> => {
    deps.onPhase?.("updating", canary, rest);
    try {
      const attempt = await deps.update(canary);
      if (!attempt.ok) return { attempt, verdict: { kind: "failed", reason: attempt.message } };
      if (signal.aborted) return { attempt, verdict: { kind: "cancelled" } };
      deps.onPhase?.("verifying", canary, rest);
      const verdict = await deps.waitForHealthy(canary, attempt, signal);
      // Cancelled while a healthy verdict was landing: the rest still waits.
      const final: CanaryVerdict = verdict.kind === "healthy" && signal.aborted ? { kind: "cancelled" } : verdict;
      released = final.kind === "healthy";
      return { attempt, verdict: final };
    } finally {
      // Every way out of the canary step ends the wait, before the rest is sent.
      deps.onPhase?.("done", canary, rest, released);
    }
  })();
  const results: Sent<T> = [{ machine: canary, attempt: step.attempt }];
  switch (step.verdict.kind) {
    case "healthy":
      return { outcome: "completed", canary, results: [...results, ...await sendAll(rest, deps.update)], untouched: [] };
    case "cancelled":
      return { outcome: "cancelled", canary, results, untouched: rest };
    case "failed":
      return { outcome: "canary_failed", canary, results, untouched: rest, reason: step.verdict.reason };
    case "timeout":
      return { outcome: "canary_timeout", canary, results, untouched: rest, reason: step.verdict.reason };
  }
}

/**
 * "Update remaining anyway" after the canary stopped the rollout: only the
 * machines it left untouched (and `canSend` still allows) are sent, in
 * parallel. The canary is not sent again; "Try again" does that.
 */
export async function continueAfterCanaryFailure<T extends CanaryCandidate>(
  stopped: Pick<StoppedCanaryFleetResult<T>, "untouched">,
  deps: Pick<CanaryFleetDeps<T>, "update"> & { canSend?: (machine: T) => boolean },
): Promise<Sent<T>> {
  const canSend = deps.canSend ?? (() => true);
  return await sendAll(stopped.untouched.filter(canSend), deps.update);
}

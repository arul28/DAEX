import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { RemoteRuntimeConnectionSnapshot, RemoteRuntimeUpdateAndRestartResult } from "../../../shared/types";
import { ipcErrorMessage } from "../../lib/format";
import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { UNKNOWN_UPDATE_IMPACT } from "../../../shared/updateImpact";
import { useAutoUpdateSnapshot } from "../app/useAutoUpdateSnapshot";
import { confirmMachineTrackSwitch, confirmMachineUpdates, type MachineWithImpact } from "./MachineUpdateImpact";
import { updateTrackLabel, type UpdateTrack } from "../../../shared/updateTrack";
import {
  connectedMachineFromConnection,
  connectedMachinesFromSnapshot,
  isMachineVersionCurrent,
  knownAdeVersions,
  machinesBehindOnTheirTrack,
  machineUpdateTrack,
  type ConnectedMachine,
  type MachineUpdateTarget,
} from "./remoteMachineModel";
import {
  describeMachineUpdateAttempt,
  machineUpdateAttemptFromResult,
  machineUpdateGraceMs,
  MACHINE_UPDATE_RECHECK_MS,
  type MachineUpdateAttempt,
} from "./machineUpdateStatus";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { adeCloudEnabled } from "../../state/cloudAccess";
import { selfUpdatingCloudMachineKeys } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountScopedCopy } from "../../state/accountScopedStorage";
import { machineUpdateDisconnectMaskMs, machineUpdateSlowThresholdMs } from "../../../shared/machineUpdating";
import {
  canaryTimeoutMs,
  continueAfterCanaryFailure,
  isStoppedByCanary,
  runCanaryFleetUpdate,
  waitForCanaryHealthy,
  type CanaryCandidate,
  type CanaryFleetOutcome,
  type CanaryFleetResult,
  type CanaryView,
  type CanaryVerdict,
} from "./canaryFleetUpdate";
import { askAfterCanaryStopped, type CanaryStoppedChoice } from "./CanaryStoppedDialog";
import { showToast } from "../app/toast/toastStore";
import { remoteConnectionSnapshotNow, subscribeRemoteConnectionSnapshot } from "../../state/projectMachines";

/**
 * "Update & restart" for other machines, as one store.
 *
 * A machine's update is one fact, and four places start or show it: the
 * Machines list, General settings, the Account page and this computer's
 * install dialog. Held per component, an update started in one read as idle
 * in the others and was forgotten when its page closed.
 */
export type MachineUpdatesState = {
  /** Machines whose `machine.updateAndRestart` call is in flight. */
  updatingIds: ReadonlySet<string>;
  /** Machines being asked what an update would stop, before the confirmation. */
  checkingIds: ReadonlySet<string>;
  /** What the last update run left behind, by machine id. */
  attempts: Readonly<Record<string, MachineUpdateAttempt>>;
  /**
   * Canary-first "Update all": the machine updated first, by id, and where it
   * is (being sent the update, or being checked once it is back).
   */
  canaryPhases: Readonly<Record<string, "updating" | "verifying">>;
  /**
   * Machines held until a canary is back healthy, by id: which canary.
   * `released`: it came back healthy and this machine's send is starting
   * (too late to cancel).
   */
  waitingOn: Readonly<Record<string, { canaryId: string; canaryName: string; released?: boolean }>>;
};

/**
 * Whether this machine's update is a download the person installs by hand
 * (a Linux `.deb`). The host's report wins; a refused attempt covers a report
 * that was stale or came from an older connection snapshot.
 */
export function machineUpdateIsManual(
  machine: { updateInstallMode?: string | null },
  attempt?: { updateInstallMode?: string | null } | null,
): boolean {
  return (machine.updateInstallMode ?? attempt?.updateInstallMode) === "manual_download";
}

// ── Attempts in flight survive a restart of this app ────────────────────────
//
// An update this computer sent is still landing when this app restarts (or the
// window reloads); without the attempt, the machine it restarted reads as
// "Can't reach" until it is back. Only attempts still in flight are kept,
// under the signed-in account (`accountScopedCopy`): they come back only for
// that account, and never on the hosted web client.

const ATTEMPTS_STORAGE_KEY = "ade.machineUpdates.inFlightAttempts.v1";

/** Still waiting on the machine by time alone: what a row knows while it is offline. */
export function machineUpdateAttemptInFlight(attempt: MachineUpdateAttempt, nowMs: number): boolean {
  return attempt.pendingVersion != null && nowMs - attempt.startedAtMs < machineUpdateGraceMs(attempt);
}

/** A stored attempt, checked field by field; anything malformed is dropped. */
function parseStoredAttempt(value: unknown, nowMs: number): MachineUpdateAttempt | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const pendingVersion = typeof raw.pendingVersion === "string" ? raw.pendingVersion.trim() : "";
  const startedAtMs = raw.startedAtMs;
  if (!pendingVersion || pendingVersion.length > 64) return null;
  if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs) || startedAtMs > nowMs + 30_000) return null;
  if (typeof raw.downloading !== "boolean" || typeof raw.message !== "string") return null;
  const sentAtMs = typeof raw.sentAtMs === "number" && Number.isFinite(raw.sentAtMs) && raw.sentAtMs <= startedAtMs
    ? raw.sentAtMs
    : undefined;
  const attempt: MachineUpdateAttempt = {
    ok: true,
    message: raw.message.slice(0, 500),
    pendingVersion,
    downloading: raw.downloading,
    startedAtMs,
    ...(sentAtMs !== undefined ? { sentAtMs } : {}),
  };
  return machineUpdateAttemptInFlight(attempt, nowMs) ? attempt : null;
}

/** The saved attempts still in flight; anything malformed is dropped. */
function parseStoredAttempts(saved: unknown): Record<string, MachineUpdateAttempt> {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  const nowMs = Date.now();
  const attempts: Record<string, MachineUpdateAttempt> = {};
  for (const [targetId, value] of Object.entries(saved as Record<string, unknown>)) {
    const attempt = targetId ? parseStoredAttempt(value, nowMs) : null;
    if (attempt) attempts[targetId] = attempt;
  }
  return attempts;
}

let attemptsCopy: ReturnType<typeof accountScopedCopy> | null = null;

function writeStoredAttempts(attempts: Readonly<Record<string, MachineUpdateAttempt>>): void {
  if (!attemptsCopy) return;
  const nowMs = Date.now();
  const kept: Record<string, Pick<MachineUpdateAttempt, "message" | "pendingVersion" | "downloading" | "startedAtMs" | "sentAtMs">> = {};
  for (const [targetId, attempt] of Object.entries(attempts)) {
    if (!attempt.ok || !machineUpdateAttemptInFlight(attempt, nowMs)) continue;
    kept[targetId] = {
      message: attempt.message,
      pendingVersion: attempt.pendingVersion,
      downloading: attempt.downloading,
      startedAtMs: attempt.startedAtMs,
      sentAtMs: attempt.sentAtMs,
    };
  }
  try {
    if (Object.keys(kept).length === 0) attemptsCopy.clear();
    else attemptsCopy.save(kept);
  } catch {
    // Storage full or blocked: the attempt still lives in memory.
  }
}

let state: MachineUpdatesState = {
  updatingIds: new Set(),
  checkingIds: new Set(),
  attempts: {},
  canaryPhases: {},
  waitingOn: {},
};
const listeners = new Set<() => void>();

function setState(patch: Partial<MachineUpdatesState>): void {
  const attemptsChanged = patch.attempts !== undefined && patch.attempts !== state.attempts;
  state = { ...state, ...patch };
  if (attemptsChanged) writeStoredAttempts(state.attempts);
  for (const listener of listeners) listener();
}

/** Subscribes to the store (`useSyncExternalStore`). */
export function subscribeMachineUpdates(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The store as it is now. */
export function machineUpdatesNow(): MachineUpdatesState {
  return state;
}

const subscribe = subscribeMachineUpdates;

function dropAttempts(): void {
  if (Object.keys(state.attempts).length > 0) setState({ attempts: {} });
}

if (typeof window !== "undefined") {
  try {
    attemptsCopy = accountScopedCopy({
      key: ATTEMPTS_STORAGE_KEY,
      // Once the account they were saved for is known: an attempt this session
      // already holds for the same machine wins.
      restore: (saved) => {
        const restored = parseStoredAttempts(saved);
        if (Object.keys(restored).every((targetId) => targetId in state.attempts)) return;
        setState({ attempts: { ...restored, ...state.attempts } });
      },
      forget: dropAttempts,
    });
  } catch {
    // Storage unavailable: attempts last for this session.
  }
}

// An update this account sent is the account's: a sign-out or another account
// drops it, in memory and on disk.
registerAccountOwnedCache("machine updates: in-flight update attempts", () => {
  attemptsCopy?.clear();
  dropAttempts();
});

/**
 * When an install attempt's "updating" words change on their own: past the
 * slow threshold, and past the time a lost link may still read as updating,
 * for each platform (the attempt does not know the machine's).
 */
function installBoundariesMs(attempt: MachineUpdateAttempt): number[] {
  if (attempt.downloading) return [];
  return [null, "win32", "darwin"].flatMap((platform) => [
    attempt.startedAtMs + machineUpdateSlowThresholdMs(platform),
    attempt.startedAtMs + machineUpdateDisconnectMaskMs(platform),
  ]);
}

function withIds(current: ReadonlySet<string>, ids: readonly string[], present: boolean): ReadonlySet<string> {
  const next = new Set(current);
  for (const id of ids) {
    if (present) next.add(id);
    else next.delete(id);
  }
  return next;
}

/** Whether this client can move another machine to the other update track. */
export function canSwitchMachineTracks(): boolean {
  const remoteRuntime = window.ade?.remoteRuntime as { switchUpdateTrack?: unknown } | undefined;
  return isAdeAvailable(remoteRuntime?.switchUpdateTrack);
}

/**
 * False in the browser client, whose `remoteRuntime` is a partial namespace
 * that cannot ask a machine to update.
 */
export function canUpdateOtherMachines(): boolean {
  const remoteRuntime = window.ade?.remoteRuntime as { updateAndRestart?: unknown } | undefined;
  return isAdeAvailable(remoteRuntime?.updateAndRestart);
}

/**
 * Asked, confirming, updating, or not back yet on the version it was sent to:
 * a second request for it must wait. A host coalesces only a call still in
 * flight, so a restart that is still landing is guarded here.
 */
export function isMachineUpdateBusy(
  current: MachineUpdatesState,
  machine: ConnectedMachine,
  nowMs = Date.now(),
): boolean {
  if (current.updatingIds.has(machine.id) || current.checkingIds.has(machine.id)) return true;
  if (current.canaryPhases[machine.id] || current.waitingOn[machine.id]) return true;
  const attempt = current.attempts[machine.id];
  return attempt != null
    && describeMachineUpdateAttempt(attempt, { ...machine, connected: true }, nowMs).inFlight;
}

/**
 * Every ADE build this computer knows of, on either track (`knownAdeVersions`),
 * from its update snapshot. A machine is offered the newest one on its own
 * track (`machineUpdateTargetVersion`).
 */
export function useKnownAdeVersions(): string[] {
  const snapshot = useAutoUpdateSnapshot();
  const { currentVersion, version, latestKnownVersion } = snapshot;
  const latestStable = snapshot.latestByTrack?.stable ?? null;
  const latestBeta = snapshot.latestByTrack?.beta ?? null;
  return useMemo(
    () => knownAdeVersions({ currentVersion, version, latestKnownVersion, latestByTrack: { stable: latestStable, beta: latestBeta } }),
    [currentVersion, version, latestKnownVersion, latestStable, latestBeta],
  );
}

/**
 * The machine keys of the cloud computers that update themselves, read from
 * the account (no pin: cloud access is the account's). Empty when ADE Cloud is
 * off or the read fails, so a machine then keeps today's Update button.
 * Never rejects.
 */
export async function readSelfUpdatingCloudKeys(): Promise<Set<string>> {
  const listMachines = window.ade?.cloud?.listMachines;
  if (!adeCloudEnabled() || !isAdeAvailable(listMachines)) return new Set();
  return selfUpdatingCloudMachineKeys(await listMachines().catch(() => null));
}

/** Leaves out the cloud computers that update themselves: they are never "behind". */
export function withoutSelfUpdatingCloud<T extends Pick<ConnectedMachine, "id" | "colorKey">>(machines: readonly T[], keys: ReadonlySet<string>): T[] {
  return keys.size === 0 ? [...machines] : machines.filter((machine) => !keys.has(machine.colorKey ?? machine.id));
}

/**
 * Connected machines behind the newest build this computer knows on their
 * own track (`knownAdeVersions`), each with the version it would be sent.
 * A cloud computer that updates itself is never one. Never rejects.
 */
export async function listOutdatedConnectedMachines(known: readonly string[]): Promise<MachineUpdateTarget[]> {
  if (known.length === 0 || !canUpdateOtherMachines()) return [];
  try {
    const snapshot = await window.ade.remoteRuntime.getConnectionSnapshot();
    const behind = machinesBehindOnTheirTrack(connectedMachinesFromSnapshot(snapshot), known)
      .filter((machine) => !machineUpdateIsManual(machine));
    // The cloud list is read only when something is behind.
    return behind.length ? withoutSelfUpdatingCloud(behind, await readSelfUpdatingCloudKeys()) : behind;
  } catch {
    return [];
  }
}

/** What an update would stop on each machine. A machine that cannot answer is "unknown". */
export async function readMachinesUpdateImpact<T extends ConnectedMachine>(
  machines: readonly T[],
): Promise<Array<T & { impact: MachineWithImpact["impact"] }>> {
  return await Promise.all(machines.map(async (machine) => ({
    ...machine,
    impact: await window.ade.remoteRuntime.getUpdateImpact(machine.id).catch(() => UNKNOWN_UPDATE_IMPACT),
  })));
}

/**
 * Each connected machine as it reports right now, read just before an update
 * is sent. The confirmation asked every machine a question first, which
 * reconnects one that restarted, so this is fresher than the list the person
 * clicked on.
 */
async function readLiveMachines(): Promise<Map<string, ConnectedMachine>> {
  try {
    const snapshot = await window.ade.remoteRuntime.getConnectionSnapshot();
    return new Map(connectedMachinesFromSnapshot(snapshot).map((machine) => [machine.id, machine]));
  } catch (error) {
    // Sending without the re-read is safe: the host refuses a version it
    // already has. Reported because the snapshot read should not fail.
    captureError(error, { fingerprint: ["machine-updates", "live-version-read"] });
    return new Map();
  }
}

function alreadyCurrentAttempt(version: string): MachineUpdateAttempt {
  return {
    ok: true,
    message: `Already on ${version} — nothing to update, nothing restarted.`,
    pendingVersion: null,
    downloading: false,
    startedAtMs: Date.now(),
  };
}

async function runMachineUpdate(machine: ConnectedMachine, targetVersion: string | null): Promise<MachineUpdateAttempt> {
  return await runMachineCall(
    machine,
    () => window.ade.remoteRuntime.updateAndRestart(machine.id, targetVersion),
    `${machine.name} updated — reconnecting…`,
  );
}

/** One update-shaped call to a machine, tracked in the store as an update attempt. */
async function runMachineCall(
  machine: ConnectedMachine,
  call: () => Promise<RemoteRuntimeUpdateAndRestartResult>,
  okMessage: string,
): Promise<MachineUpdateAttempt> {
  const { [machine.id]: _previous, ...otherAttempts } = state.attempts;
  setState({
    updatingIds: withIds(state.updatingIds, [machine.id], true),
    attempts: otherAttempts,
  });
  let attempt: MachineUpdateAttempt;
  // Before the send: a refusal the target writes while its answer travels
  // back must still belong to this attempt. Waits count from the answer.
  const sentAtMs = Date.now();
  try {
    const result = await call();
    attempt = machineUpdateAttemptFromResult(result, okMessage, Date.now(), sentAtMs);
  } catch (error) {
    attempt = {
      ok: false,
      // Without Electron's "Error invoking remote method" wrapper: the row shows this.
      message: ipcErrorMessage(error) || `${BRAND.NAME} couldn't reach ${machine.name}. Try again.`,
      pendingVersion: null,
      downloading: false,
      startedAtMs: Date.now(),
    };
  }
  setState({
    updatingIds: withIds(state.updatingIds, [machine.id], false),
    attempts: { ...state.attempts, [machine.id]: attempt },
  });
  return attempt;
}

/** A machine a released rollout reserved stops waiting: its own send is claiming it now. */
function releaseWaiting(machineId: string): void {
  if (!state.waitingOn[machineId]) return;
  const { [machineId]: _released, ...waitingOn } = state.waitingOn;
  setState({ waitingOn });
}

/**
 * Sends machines their updates, each reading its live state once per batch
 * first: a machine that already runs its target (the list read a stale
 * version) is not sent anything, since an update it does not need would still
 * restart it on older hosts, stopping whatever runs there. The host refuses
 * too; this is the first of the two guards. `fresh()` starts a new batch, so
 * the machines sent after a canary are judged on versions read after it.
 */
function machineUpdateSender<T extends MachineUpdateTarget>(): { send: (machine: T) => Promise<MachineUpdateAttempt>; fresh: () => void } {
  let live: Promise<Map<string, ConnectedMachine>> | null = null;
  return {
    fresh: () => {
      live = null;
    },
    send: async (machine) => {
      const { targetVersion } = machine;
      live ??= readLiveMachines();
      const liveMachine = (await live).get(machine.id) ?? null;
      // An update this computer sent that is still landing (a canary that
      // timed out, then "Try again") is waited on, not sent a second time:
      // the host only coalesces a call still in flight, not a restart.
      // Only the same build: one landing an older build is sent the new one.
      const existing = state.attempts[machine.id];
      if (existing?.ok && existing.pendingVersion && (!targetVersion || existing.pendingVersion === targetVersion)) {
        const view = liveMachine ? { ...liveMachine, connected: true } : { ...machine, connected: false };
        if (describeMachineUpdateAttempt(existing, view, Date.now()).inFlight) {
          releaseWaiting(machine.id);
          return existing;
        }
      }
      if (targetVersion) {
        const liveVersion = liveMachine?.version ?? null;
        if (isMachineVersionCurrent(liveVersion, targetVersion)) {
          const attempt = alreadyCurrentAttempt(liveVersion ?? targetVersion);
          releaseWaiting(machine.id);
          setState({ attempts: { ...state.attempts, [machine.id]: attempt } });
          return attempt;
        }
      }
      // Released and claimed with no await between: no other request can
      // take the machine in the gap (`runMachineCall` marks it updating first).
      releaseWaiting(machine.id);
      return await runMachineUpdate(machine, targetVersion);
    },
  };
}

/** The canary as the snapshot shows it now; null when it is no longer a saved machine. */
function canaryViewFromSnapshot(
  snapshot: RemoteRuntimeConnectionSnapshot | null,
  machine: ConnectedMachine,
): CanaryView | null {
  const connection = snapshot?.connections.find((entry) => entry.target.id === machine.id);
  if (!connection) return null;
  // A dropped link held as "connected" while it comes back is not healthy.
  const ready = connection.state === "connected" && connection.reconnectingSinceMs == null;
  if (ready) return { ...connectedMachineFromConnection(connection), connected: true };
  return {
    version: machine.version,
    track: machine.track,
    appTrack: machine.appTrack,
    hostStartedAt: machine.hostStartedAt ?? null,
    hostUpdateBlock: machine.hostUpdateBlock ?? null,
    connected: false,
  };
}

/**
 * Waits on the window's shared connection feed (no polling, out-of-order
 * snapshots already dropped) until the canary is back healthy, failed or
 * timed out.
 */
function waitForMachineHealthy(machine: MachineUpdateTarget, attempt: MachineUpdateAttempt, signal: AbortSignal): Promise<CanaryVerdict> {
  const timeoutMs = canaryTimeoutMs(attempt, machine.arch, Date.now());
  const target = attempt.pendingVersion ?? machine.targetVersion ?? "the new version";
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  const viewNow = () => canaryViewFromSnapshot(remoteConnectionSnapshotNow(), machine);
  return waitForCanaryHealthy({
    attempt,
    targetVersion: machine.targetVersion,
    subscribe: (onView) => subscribeRemoteConnectionSnapshot(() => onView(viewNow())),
    read: async () => viewNow(),
    timeoutMs,
    timeoutReason: `It wasn't back on ${target} after ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`,
    signal,
  });
}

/** Rollouts whose remainder can still be cancelled, by canary id. */
const rolloutControllers = new Map<string, AbortController>();

/**
 * "Cancel" beside a machine waiting on a canary: the machines still waiting
 * are not sent anything. The canary's own update, already sent, carries on.
 */
export function cancelCanaryRollout(canaryId: string): void {
  const controller = rolloutControllers.get(canaryId);
  if (!controller) return;
  controller.abort();
  // The rows stop saying "Waiting for…" now, not when the canary is back.
  const waitingOn = Object.fromEntries(Object.entries(state.waitingOn).filter(([, entry]) => entry.canaryId !== canaryId));
  setState({ waitingOn });
}

/** The tooltip of "Stop waiting", on every surface. */
export const STOP_WAITING_FOR_UPDATE_TITLE =
  "Forget this update on this computer so you can try again. An install already running on that machine goes on.";

/**
 * Whether a row offers "Stop waiting": the machine answered and this computer
 * still waits on it (`status.inFlight`), and no canary-first rollout holds the
 * row with its own Cancel.
 */
export function canStopWaitingForMachineUpdate(
  current: MachineUpdatesState,
  machineId: string,
  status: { inFlight: boolean } | null | undefined,
): boolean {
  return status?.inFlight === true
    && !current.updatingIds.has(machineId)
    && !current.waitingOn[machineId];
}

/**
 * "Stop waiting" beside a machine whose update is still landing: this
 * computer forgets the wait, so Update works again at once. It does not stop
 * an install that already runs on that machine. A canary-first rollout that
 * waits on it stops too, and the machines held for it are not sent anything.
 */
export function stopWaitingForMachineUpdate(machineId: string): void {
  if (rolloutControllers.has(machineId)) cancelCanaryRollout(machineId);
  if (!(machineId in state.attempts)) return;
  const { [machineId]: _forgotten, ...attempts } = state.attempts;
  setState({ attempts });
}

/**
 * Moves the store with the rollout. On "done" the waiting machines are let go,
 * unless the rollout `released` them: then each stays reserved until its own
 * send claims it (`releaseWaiting`), so no other request can take it between.
 */
function setCanaryPhase(phase: "updating" | "verifying" | "done", canary: ConnectedMachine, waiting: readonly ConnectedMachine[], released = false): void {
  const { [canary.id]: _phase, ...otherPhases } = state.canaryPhases;
  const waitingOn = { ...state.waitingOn };
  for (const machine of waiting) {
    if (phase === "done") {
      const entry = waitingOn[machine.id];
      if (entry?.canaryId !== canary.id) continue;
      if (released) waitingOn[machine.id] = { ...entry, released: true };
      else delete waitingOn[machine.id];
    } else {
      waitingOn[machine.id] = { canaryId: canary.id, canaryName: canary.name };
    }
  }
  setState({
    canaryPhases: phase === "done" ? otherPhases : { ...otherPhases, [canary.id]: phase },
    waitingOn,
  });
}

/** The words for Cancel beside a machine waiting on a canary, on every surface. */
function canaryCancelLabel(canaryName: string): string {
  return `Don't update the computers waiting for ${canaryName}`;
}

/** What a canary-first rollout says on a machine's row: the canary's step, or the canary it waits for (with Cancel). */
export type MachineCanaryLine = {
  text: string;
  waitingFor: { canaryId: string; canaryName: string; cancelLabel: string } | null;
};

export function machineCanaryLine(current: MachineUpdatesState, machineId: string): MachineCanaryLine | null {
  const phase = current.canaryPhases[machineId];
  if (phase) return { text: phase === "updating" ? "Updating first (canary)…" : "Verifying health…", waitingFor: null };
  const waiting = current.waitingOn[machineId];
  // Its send is starting: no Cancel, which could no longer stop it.
  if (waiting?.released) return { text: "Starting update…", waitingFor: null };
  return waiting
    ? {
        text: `Waiting for ${waiting.canaryName}…`,
        waitingFor: { canaryId: waiting.canaryId, canaryName: waiting.canaryName, cancelLabel: canaryCancelLabel(waiting.canaryName) },
      }
    : null;
}

/**
 * `canary_fleet_update` (feature "updates", mode manual): how canary-first
 * rollouts end. Closed outcome only, once per outcome an hour; never a
 * machine, a version or the reason.
 */
function captureCanaryOutcome(outcome: Exclude<CanaryFleetOutcome, "single">): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "updates", action: "canary_fleet_update", outcome, mode: "manual", source: "renderer_route" },
    dedupeKey: `canary_fleet_update:${outcome}`,
    minimumIntervalMs: 60 * 60_000,
  }).catch(() => undefined);
}

/** Any canary-first rollout still running (a canary out, or machines waiting on one). */
export function hasActiveCanaryRollout(): boolean {
  return Object.keys(state.canaryPhases).length > 0 || Object.keys(state.waitingOn).length > 0;
}

/** A canary of a rollout in progress, or a machine waiting on one. */
export function isMachineInCanaryRollout(machineId: string): boolean {
  return Boolean(state.canaryPhases[machineId] || state.waitingOn[machineId]);
}

/**
 * Whether an agreed update may be sent to this machine now: not a manual
 * download, no update call in flight, not a canary or waiting on one. An
 * earlier update still landing is let through on purpose: the sender waits
 * on it instead of sending it twice (`machineUpdateSender`).
 */
function canSendMachineUpdate(machine: MachineUpdateTarget): boolean {
  return !machineUpdateIsManual(machine, state.attempts[machine.id])
    && !state.updatingIds.has(machine.id)
    && !isMachineInCanaryRollout(machine.id);
}

/**
 * Runs an update the person already agreed to, on each machine that can be
 * sent one (`canSendMachineUpdate`), and resolves once it is over. Each
 * machine is sent its own `targetVersion`, a build on its own track; null
 * lets that machine take the newest build on its track.
 *
 * Two or more machines go canary-first (`runCanaryFleetUpdate`): one updates,
 * and the rest wait until it is back healthy on its target. A canary that
 * fails, rolls back or times out leaves the rest untouched (`untouched`).
 */
export async function runMachineUpdates<T extends CanaryCandidate>(
  machines: readonly T[],
): Promise<CanaryFleetResult<T>> {
  const sender = machineUpdateSender<T>();
  const controller = new AbortController();
  const result = await runCanaryFleetUpdate(machines.filter(canSendMachineUpdate), {
    update: sender.send,
    waitForHealthy: waitForMachineHealthy,
    onPhase: (phase, canary, waiting, released) => {
      if (phase === "updating") rolloutControllers.set(canary.id, controller);
      if (phase === "done") {
        if (rolloutControllers.get(canary.id) === controller) rolloutControllers.delete(canary.id);
        // The rest is judged on versions read after the canary.
        sender.fresh();
      }
      setCanaryPhase(phase, canary, waiting, released);
    },
  }, { signal: controller.signal });
  // A send that threw before claiming its machine must not leave it reserved.
  if (result.outcome !== "single") {
    const left = Object.entries(state.waitingOn).filter(([, entry]) => entry.canaryId === result.canary.id);
    if (left.length > 0) setState({ waitingOn: Object.fromEntries(Object.entries(state.waitingOn).filter(([, entry]) => entry.canaryId !== result.canary.id)) });
  }
  if (result.outcome !== "single") captureCanaryOutcome(result.outcome);
  if (isStoppedByCanary(result)) {
    // Grouped by outcome only: never a machine name, a version or a path.
    captureProblem("Canary-first machine update stopped the rollout", {
      level: "warning",
      handled: true,
      fingerprint: ["machine-updates", "canary-stopped", result.outcome],
      tags: { outcome: result.outcome, untouched: result.untouched.length },
    });
  }
  return result;
}

/** How a rollout ended once the person answered every "stopped" dialog. */
export type SettledCanaryRollout<T extends CanaryCandidate> = {
  /** The last run (a "Try again" replaces the first). */
  final: CanaryFleetResult<T>;
  /** Each machine sent an update along the way, with its latest attempt. */
  sent: Array<{ machine: T; attempt: MachineUpdateAttempt }>;
  /** The answer to the last "stopped" dialog; null when it never stopped, or it was closed. */
  choice: CanaryStoppedChoice;
  /** What "Update remaining anyway" sent, when picked. */
  remaining: Array<{ machine: T; attempt: MachineUpdateAttempt }> | null;
  /** Machines never sent anything by the end. */
  untouched: T[];
};

/**
 * After a canary stopped the rollout, asks what next until it is settled:
 * Try again (the whole set, canary first, through `rerun`), Update remaining
 * anyway (only the untouched machines), leave them, or (from this computer's
 * install, with `restartLabel`) restart this computer only.
 */
export async function settleCanaryRollout<T extends CanaryCandidate>(
  first: CanaryFleetResult<T>,
  options: { restartLabel?: string; rerun?: (machines: readonly T[]) => Promise<CanaryFleetResult<T>> } = {},
): Promise<SettledCanaryRollout<T>> {
  const rerun = options.rerun ?? runMachineUpdates;
  const sent = new Map<string, { machine: T; attempt: MachineUpdateAttempt }>();
  const record = (entries: ReadonlyArray<{ machine: T; attempt: MachineUpdateAttempt }>) => {
    for (const entry of entries) sent.set(entry.machine.id, entry);
  };
  record(first.results);
  let final = first;
  let choice: CanaryStoppedChoice = null;
  let remaining: SettledCanaryRollout<T>["remaining"] = null;
  while (isStoppedByCanary(final)) {
    choice = await askAfterCanaryStopped({
      canaryId: final.canary.id,
      canaryName: final.canary.name,
      untouchedCount: final.untouched.length,
      reason: final.reason,
      timedOut: final.outcome === "canary_timeout",
      restartLabel: options.restartLabel,
    });
    if (choice !== "retry") break;
    // "Try again" goes canary first or not at all: a canary another request
    // holds now would leave the rest sent with no health check.
    if (!canSendMachineUpdate(final.canary)) {
      showToast({ tone: "warning", title: `${final.canary.name} is busy`, message: "Try again once its update finishes.", report: false });
      choice = null;
      break;
    }
    final = await rerun([final.canary, ...final.untouched]);
    record(final.results);
  }
  if (choice === "remaining" && isStoppedByCanary(final)) {
    remaining = await continueAfterCanaryFailure(final, { update: machineUpdateSender<T>().send, canSend: canSendMachineUpdate });
    record(remaining);
  }
  const untouched = final.outcome === "single" ? [] : final.untouched.filter((machine) => !sent.has(machine.id));
  return { final, sent: [...sent.values()], choice, remaining, untouched };
}

/**
 * "Update & restart" from a machine row or "Update all": names what is
 * running on each machine and waits for a yes before anything restarts.
 * Resolves once the rollout is settled (null when nothing was asked or the
 * person said no).
 */
export async function requestMachineUpdates(
  machines: readonly MachineUpdateTarget[],
): Promise<SettledCanaryRollout<MachineUpdateTarget & { impact: MachineWithImpact["impact"] }> | null> {
  // A machine already being asked or updated is not asked a second time.
  const idle = machines.filter((machine) => !machineUpdateIsManual(machine, state.attempts[machine.id]) && !isMachineUpdateBusy(state, machine));
  if (idle.length === 0 || !canUpdateOtherMachines()) return null;
  const ids = idle.map((machine) => machine.id);
  setState({ checkingIds: withIds(state.checkingIds, ids, true) });
  let confirmed = false;
  let withImpact: Awaited<ReturnType<typeof readMachinesUpdateImpact<MachineUpdateTarget>>> = [];
  try {
    withImpact = await readMachinesUpdateImpact(idle);
    confirmed = await confirmMachineUpdates(withImpact);
  } finally {
    setState({ checkingIds: withIds(state.checkingIds, ids, false) });
  }
  if (!confirmed) return null;
  // The impact just read picks the canary: the machine an update interrupts least.
  return await settleCanaryRollout(await runMachineUpdates(withImpact));
}

/**
 * "Stable / Beta" on a machine's row: names what is running there, and on yes
 * asks that machine to switch (its own database guard, then the install of
 * that track's build). The outcome shows as the row's update line.
 */
export async function requestMachineTrackSwitch(machine: ConnectedMachine, track: UpdateTrack): Promise<void> {
  if (!canSwitchMachineTracks() || isMachineUpdateBusy(state, machine) || machineUpdateTrack(machine) === track) return;
  const switchUpdateTrack = window.ade.remoteRuntime.switchUpdateTrack;
  if (!switchUpdateTrack) return;
  setState({ checkingIds: withIds(state.checkingIds, [machine.id], true) });
  let confirmed = false;
  try {
    const [withImpact] = await readMachinesUpdateImpact([machine]);
    confirmed = withImpact ? await confirmMachineTrackSwitch(withImpact, track) : false;
  } finally {
    setState({ checkingIds: withIds(state.checkingIds, [machine.id], false) });
  }
  if (!confirmed) return;
  await runMachineCall(
    machine,
    () => switchUpdateTrack(machine.id, track),
    `${machine.name} is switching to ${updateTrackLabel(track)} — reconnecting…`,
  );
}

/**
 * The store, plus a clock that moves when an in-flight update's grace runs
 * out, so a machine that never came back on the new version gets told so
 * instead of "reconnecting…".
 */
export function useMachineUpdates(): MachineUpdatesState & { nowMs: number } {
  const current = useSyncExternalStore(subscribe, () => state, () => state);
  const [clockMs, setClockMs] = useState(() => Date.now());
  useEffect(() => {
    let nextDeadlineMs: number | null = null;
    for (const attempt of Object.values(current.attempts)) {
      if (!attempt.pendingVersion) continue;
      const graceEndMs = attempt.startedAtMs + machineUpdateGraceMs(attempt);
      if (graceEndMs <= clockMs) continue;
      // Before the grace ends, look again every so often: a brain that came
      // back on the old version fails the attempt a minute after it started
      // (`MACHINE_UPDATE_OLD_BRAIN_SETTLE_MS`), and nothing else redraws then.
      // "Taking longer than usual" and the end of "updating" land on time too.
      const boundaryMs = installBoundariesMs(attempt)
        .filter((at) => at > clockMs)
        .reduce((earliest, at) => Math.min(earliest, at), graceEndMs);
      const deadlineMs = Math.min(boundaryMs, clockMs + MACHINE_UPDATE_RECHECK_MS);
      nextDeadlineMs = nextDeadlineMs == null ? deadlineMs : Math.min(nextDeadlineMs, deadlineMs);
    }
    if (nextDeadlineMs == null) return;
    const timer = window.setTimeout(
      () => setClockMs(Date.now()),
      Math.max(0, nextDeadlineMs - Date.now()) + 250,
    );
    return () => window.clearTimeout(timer);
  }, [current.attempts, clockMs]);
  // Read at render: the clock above only moves at a deadline, and an attempt
  // that started since must not be judged against an older time.
  return { ...current, nowMs: Date.now() };
}

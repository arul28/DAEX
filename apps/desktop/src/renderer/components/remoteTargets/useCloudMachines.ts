import { useSyncExternalStore } from "react";
import { cloudMachineSettling, type CloudMachine, type CloudMachinesResult } from "../../../shared/adeCloud";
import { cloudMacPhaseOf, cloudMacPhaseSettling } from "../../../shared/cloudMac";
import { captureError } from "../../../shared/sentry/capture";
import { extractError, ipcErrorMessage } from "../../lib/format";
import { accountReadStamp, isAccountReadCurrent, onAccountScopeChange } from "../../state/accountScopedStorage";
import { cloudLaneIndexFresh, noteCloudLaneMachines } from "../../state/adeCloudLaneIndex";
import { freeModelViewerGeneration, noteCloudAccountRead, setCloudAccountFed } from "../../state/cloudAccountStore";
import { chatLaunchStore } from "../../state/chatLaunchStore";
import { isChatLaunchSucceeded } from "../../../shared/chatLaunch";

/** While a box is waking, sleeping or resizing, how often its state is read again. */
const SETTLING_POLL_MS = 4_000;
/** After the first minute of settling (a Mac waiting in the queue, a long save), the re-reads slow down to this. */
const SETTLING_POLL_SLOW_MS = 15_000;
const SETTLING_POLL_FAST_FOR_MS = 60_000;
/** A box that never settles stops the quick re-reads after this; focus reads again. */
const SETTLING_POLL_LIMIT_MS = 5 * 60_000;
/** A surface that opens this soon after a read shares it instead of asking again. */
const JOIN_LAST_READ_MS = 2_000;
/** A read that brought no account is read again after each of these, then waits for focus or a cloud event. */
const ACCOUNT_RETRY_MS = [2_000, 4_000, 8_000];
/** After this long with no account, whoever waits for it goes on without it (`accountUnread`). */
const ACCOUNT_UNREAD_AFTER_MS = 15_000;

export type CloudMachinesState = {
  /** The last answer; it stays while a refresh runs, so the cards never flicker. */
  result: CloudMachinesResult | null;
  loading: boolean;
  /** ADE could not ask at all (the call threw). */
  loadError: string | null;
  /** The account could not be read in time: unknown for now, so nothing should keep waiting for it. */
  accountUnread: boolean;
  refresh: () => void;
};

type Snapshot = Omit<CloudMachinesState, "refresh">;

const EMPTY: Snapshot = { result: null, loading: false, loadError: null, accountUnread: false };

let snapshot = EMPTY;
/**
 * The last answer with an account, kept after the last surface closes, for
 * Settings › DAEX Cloud to draw at once on its next open while its fresh
 * read runs (`lastCloudMachinesResult`). In memory only, dropped on another
 * account: never a copy anything decides from.
 */
let retained: CloudMachinesResult | null = null;
const listeners = new Set<() => void>();
/**
 * Surfaces that want the quick re-reads while a box settles (the machine
 * cards). A surface that only needs the list in memory (the composer's Run
 * on menu) subscribes without them, so it never starts that timer itself.
 */
let settlingSubscribers = 0;
/** Counts the reads: only the newest one's answer is used. */
let generation = 0;
let newestRead: Promise<void> = Promise.resolve();
let lastReadAt = 0;
let lastCompletedAt = 0;
let unsubscribedRefreshPromise: Promise<void> | null = null;
let settlingSince: number | null = null;
let settlingTimer: number | null = null;
let stopWatching: (() => void) | null = null;

const snapshotListeners = new Set<() => void>();

/** Passive subscription to `watchedCloudMachines()` updates without starting network reads or focus listeners. */
export function subscribeCloudMachinesSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function publish(next: Partial<Snapshot>): void {
  if (listeners.size === 0) return;
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
  for (const listener of snapshotListeners) listener();
}

function clearSettlingTimer(): void {
  if (settlingTimer != null) window.clearTimeout(settlingTimer);
  settlingTimer = null;
}

/**
 * A box between two states. A Mac's `state` comes from the server's status,
 * which reads "stopped" while the Mac still saves its drive (and "stopped"
 * while it waits in the queue), so its own phase counts too.
 */
function cloudMachineSettlingNow(machine: Pick<CloudMachine, "state" | "mac">): boolean {
  return cloudMachineSettling(machine.state) || (machine.mac != null && cloudMacPhaseSettling(cloudMacPhaseOf(machine.mac)));
}

function scheduleSettlingRead(result: CloudMachinesResult | null): void {
  clearSettlingTimer();
  if (settlingSubscribers === 0 || !result?.machines.some(cloudMachineSettlingNow)) {
    settlingSince = null;
    return;
  }
  settlingSince ??= Date.now();
  const settlingFor = Date.now() - settlingSince;
  if (settlingFor > SETTLING_POLL_LIMIT_MS) return;
  settlingTimer = window.setTimeout(load, settlingFor < SETTLING_POLL_FAST_FOR_MS ? SETTLING_POLL_MS : SETTLING_POLL_SLOW_MS);
}

let accountRetries = 0;
let accountRetryTimer: number | null = null;
let accountUnreadTimer: number | null = null;

function clearAccountWait(): void {
  if (accountRetryTimer != null) window.clearTimeout(accountRetryTimer);
  if (accountUnreadTimer != null) window.clearTimeout(accountUnreadTimer);
  accountRetryTimer = null;
  accountUnreadTimer = null;
  accountRetries = 0;
}

/**
 * One failed read must not leave a new draft without its account until the
 * window takes focus: a prompt sent from Home waits for it.
 */
function followAccount(result: CloudMachinesResult | null): void {
  if (result?.state === "ok" && result.account) {
    clearAccountWait();
    if (snapshot.accountUnread) publish({ accountUnread: false });
    return;
  }
  // Signed out, or refused: reading again changes nothing.
  if (!accountReadStamp().scope || result?.state === "access_refused") return;
  const wait = ACCOUNT_RETRY_MS[accountRetries];
  if (wait === undefined || accountRetryTimer != null) return;
  accountRetries += 1;
  accountRetryTimer = window.setTimeout(() => {
    accountRetryTimer = null;
    load();
  }, wait);
}

function load(): void {
  const listMachines = window.ade?.cloud?.listMachines;
  if (!listMachines || listeners.size === 0) return;
  // This read stands in for a retry that waits.
  if (accountRetryTimer != null) window.clearTimeout(accountRetryTimer);
  accountRetryTimer = null;
  if (!snapshot.result?.account && !snapshot.accountUnread) {
    accountUnreadTimer ??= window.setTimeout(() => {
      accountUnreadTimer = null;
      if (!snapshot.result?.account) publish({ accountUnread: true });
    }, ACCOUNT_UNREAD_AFTER_MS);
  }
  const current = ++generation;
  const account = accountReadStamp();
  const viewer = freeModelViewerGeneration();
  lastReadAt = Date.now();
  publish({ loading: true });
  newestRead = listMachines().then(
    (result) => {
      if (current !== generation) return;
      // Re-read if the account or its Free Models consent changed while
      // this request was pending. A stale grant must not undo an opt-out.
      if (!isAccountReadCurrent(account) || (result?.state === "ok" && viewer !== freeModelViewerGeneration())) {
        load();
        return;
      }
      // The lane computers outlive this read, for the composer and chat chips.
      // An unread list (the web app with no computer online) is not "no computers": keep the last index.
      if (result?.state === "ok" && !result.computersUnread) noteCloudLaneMachines(result.machines);
      // And the account, for the header, the invite pill and Settings › Account.
      noteCloudAccountRead(result);
      if (result?.state === "ok" && result.account) retained = result;
      else if (result?.state === "not_connected" || result?.state === "access_refused") retained = null;
      publish({ result, loadError: null });
      followAccount(result);
      scheduleSettlingRead(result);
    },
    (error: unknown) => {
      if (current !== generation) return;
      publish({ loadError: ipcErrorMessage(error) || extractError(error) });
      // The last answer stays on screen; only a list with no account is read again.
      followAccount(snapshot.result);
    },
  ).finally(() => {
    if (current === generation) {
      lastCompletedAt = Date.now();
      publish({ loading: false });
    }
  });
}

// Another account, or none: the last account's computers leave the shared list
// now, and a surface still open reads the new account's.
onAccountScopeChange(() => {
  retained = null;
  lastReadAt = 0;
  lastCompletedAt = 0;
  unsubscribedRefreshPromise = null;
  clearAccountWait();
  publish({ result: null, loadError: null, accountUnread: false });
  if (listeners.size > 0) load();
});

function onWindowFocus(): void {
  if (snapshot.loading || unsubscribedRefreshPromise) return;
  if (Date.now() - Math.max(lastReadAt, lastCompletedAt) <= JOIN_LAST_READ_MS) return;
  load();
}

function startWatching(): void {
  const off = window.ade?.cloud?.onStatusChanged?.(load);
  window.addEventListener("focus", onWindowFocus);
  setCloudAccountFed(true);
  stopWatching = () => {
    off?.();
    window.removeEventListener("focus", onWindowFocus);
    setCloudAccountFed(false);
    stopWatching = null;
  };
}

function subscribeWith(listener: () => void, settle: boolean): () => void {
  const first = listeners.size === 0;
  listeners.add(listener);
  if (settle) settlingSubscribers += 1;
  if (first) startWatching();
  if (first || Date.now() - lastReadAt > JOIN_LAST_READ_MS) load();
  // Joined a fresh read that a quiet surface started: the settle re-reads start from it.
  else if (settle && settlingTimer == null && !snapshot.loading) scheduleSettlingRead(snapshot.result);
  return () => {
    listeners.delete(listener);
    if (settle) {
      settlingSubscribers -= 1;
      if (settlingSubscribers === 0) {
        clearSettlingTimer();
        settlingSince = null;
      }
    }
    if (listeners.size > 0) return;
    stopWatching?.();
    clearSettlingTimer();
    clearAccountWait();
    settlingSince = null;
    snapshot = EMPTY;
  };
}

/**
 * The last list with an account this window read, even with no surface open:
 * only for drawing a page at once while its own fresh read runs. Null after
 * a sign-out, another account, or lost access.
 */
export function lastCloudMachinesResult(): CloudMachinesResult | null {
  return retained;
}

/**
 * The list as last read, while some surface keeps it current (it is read again
 * on cloud events and window focus). Null when nothing watches it, since a
 * snapshot nobody refreshes can predate a create or a move.
 */
export function watchedCloudMachines(): CloudMachinesResult | null {
  return listeners.size > 0 ? snapshot.result : null;
}

/** The last read error while a surface watches the list; null when the last read succeeded or nothing watches. */
export function watchedCloudMachinesError(): string | null {
  return listeners.size > 0 ? snapshot.loadError : null;
}

/**
 * Reads the list again now, after an action taken where no surface watches it
 * (a cloud lane's chat header). With a surface open this is its own read;
 * without one, a single read that only refreshes the lane computer index and
 * the account, so a menu built from them stops offering what was just done.
 * Resolves once the newest read is in (or failed), for a caller that goes on from it.
 */
export async function refreshCloudMachines(): Promise<void> {
  readAgain();
  // A read that starts meanwhile (a cloud event, a surface that opens) replaces this one.
  let read: Promise<void>;
  do {
    read = newestRead;
    await read;
  } while (read !== newestRead);
}

function readAgain(): void {
  if (listeners.size > 0) {
    load();
    return;
  }
  const listMachines = window.ade?.cloud?.listMachines;
  if (!listMachines) return;
  // One already out can predate what was just done: only this one's answer is used.
  const current = ++generation;
  const account = accountReadStamp();
  const viewer = freeModelViewerGeneration();
  lastReadAt = Date.now();
  const run = listMachines().then(
    (result) => {
      if (current !== generation) return;
      if (!isAccountReadCurrent(account) || (result?.state === "ok" && viewer !== freeModelViewerGeneration())) {
        readAgain();
        return;
      }
      // An unread list (the web app with no computer online) is not "no computers": keep the last index.
      if (result?.state === "ok" && !result.computersUnread) noteCloudLaneMachines(result.machines);
      noteCloudAccountRead(result);
      if (result?.state === "ok" && result.account) retained = result;
      else if (result?.state === "not_connected" || result?.state === "access_refused") retained = null;
    },
    (error: unknown) => {
      captureError(error, { fingerprint: ["cloud", "machines_refresh"], handled: true });
    },
  ).finally(() => {
    if (unsubscribedRefreshPromise !== run) return;
    unsubscribedRefreshPromise = null;
    if (isAccountReadCurrent(account)) lastCompletedAt = Date.now();
  });
  unsubscribedRefreshPromise = run;
  newestRead = run;
}

/** Whether a read of the list is out now, whoever started it. */
export function cloudMachinesReading(): boolean {
  return unsubscribedRefreshPromise !== null || (listeners.size > 0 && snapshot.loading);
}

/**
 * Whether the last list read shows the computer with this account machine key
 * on, or done trying (a Mac whose start failed or whose drive is lost, a
 * computer in error): a wake has nothing more for the list to follow.
 */
export function cloudMachineWakeSettled(machineKey: string): boolean {
  const result = (listeners.size > 0 ? snapshot.result : null) ?? retained;
  if (result?.state !== "ok") return false;
  const key = machineKey.toLowerCase();
  const machine = result.machines.find((candidate) => candidate.machineKey?.toLowerCase() === key);
  if (!machine) return false;
  if (machine.mac) {
    const phase = cloudMacPhaseOf(machine.mac, machine.status);
    return phase === "running" || phase === "start_failed" || phase === "drive_lost";
  }
  return machine.state === "running" || machine.state === "error";
}

/** The least time between two reads that `refreshCloudMachinesIfStale` starts. */
const STALE_REFRESH_GAP_MS = 60_000;
let staleRefreshAt = 0;

/**
 * Reads the list once when no read in this window is fresh, at most once a
 * minute: a page that names a copy's computer (the no-machine page, the
 * copies menu) must know an ADE Cloud computer from its first render, not only
 * after Connections opened.
 */
export function refreshCloudMachinesIfStale(): void {
  if (cloudLaneIndexFresh()) return;
  const now = Date.now();
  if (now - staleRefreshAt < STALE_REFRESH_GAP_MS) return;
  staleRefreshAt = now;
  refreshCloudMachines();
}

/**
 * A desktop launch to ADE Cloud that just got its computer's project (clone
 * done) or its agent: read the account's computers again, once for each. The
 * lane index then knows the new computer, so its lane reads "on ADE Cloud"
 * and its main checkout stays out of the lane lists. Without this, a launch
 * made while no Connections surface was open left the index at its last read
 * (the second of two parallel lanes showed as a plain machine). ADE Web's
 * launches do the same in `cloudChatLaunches`.
 */
const cloudLaunchReadsDone = new Set<string>();
if (typeof window !== "undefined") {
  chatLaunchStore.subscribe((state) => {
    let read = false;
    for (const entry of Object.values(state.entries)) {
      const launch = entry.snapshot;
      if (!launch.cloud) continue;
      if (launch.cloud.binding && !cloudLaunchReadsDone.has(`${launch.launchId}:binding`)) {
        cloudLaunchReadsDone.add(`${launch.launchId}:binding`);
        read = true;
      }
      if (isChatLaunchSucceeded(launch) && !cloudLaunchReadsDone.has(`${launch.launchId}:started`)) {
        cloudLaunchReadsDone.add(`${launch.launchId}:started`);
        read = true;
      }
    }
    if (read) refreshCloudMachines();
  });
}

const subscribe = (listener: () => void) => subscribeWith(listener, true);
const subscribeQuiet = (listener: () => void) => subscribeWith(listener, false);
const subscribeNothing = () => () => undefined;
const readSnapshot = () => snapshot;
const readEmpty = () => EMPTY;

/**
 * The account's ADE Cloud boxes for the machine list. Account-level: it asks
 * this desktop's main process with no pin (cloud access is the account's).
 *
 * One shared read however many surfaces show it. Read when the first surface
 * opens, on window focus and when the integration changes, never on a standing
 * poll; only while a box is moving between states does it read again every few
 * seconds, until the box settles.
 */
export function useCloudMachines(enabled: boolean, options?: { settle?: boolean }): CloudMachinesState {
  const settle = options?.settle ?? true;
  const state = useSyncExternalStore(
    enabled ? (settle ? subscribe : subscribeQuiet) : subscribeNothing,
    enabled ? readSnapshot : readEmpty,
    readEmpty,
  );
  return { ...state, refresh: load };
}

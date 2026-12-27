import { useSyncExternalStore } from "react";
import { registerAccountOwnedCache } from "./accountOwnedCaches";

/**
 * Web ad-blocker detection store for DAEX's ad-supported surfaces.
 *
 * Only sets `detected = true` when a sponsored request/beacon fails with a
 * network error while `navigator.onLine !== false` AND a fresh reachability
 * probe confirms the DAEX account API itself is reachable right then.
 * Beacon failures additionally require two consecutive blocked beacons so a
 * single transient drop or navigation cancel never false-positives.
 */
export type SponsoredAdBlockerState = {
  detected: boolean;
  checking: boolean;
  stillBlocked: boolean;
  /** Calm confirmation shown when the ad blocker is confirmed off while the account remains paused until the next message. */
  recoveredNote: string | null;
};

export type PotentialAdBlockSource = "ad" | "beacon";
export type RecheckAdBlockOutcome = boolean | "needs_next_message";

const CONSECUTIVE_BLOCKED_BEACONS_THRESHOLD = 2;

const INITIAL_STATE: SponsoredAdBlockerState = {
  detected: false,
  checking: false,
  stillBlocked: false,
  recoveredNote: null,
};

let state: SponsoredAdBlockerState = INITIAL_STATE;
/** Monotonic generation bumped on clear, manual recheck, and account reset so stale in-flight probes cannot trip `detected`. */
let stateGeneration = 0;
/** Bumped on every successful Gravity beacon delivery (and resets) so earlier in-flight beacon failure probes cannot trip `detected`. */
let beaconGeneration = 0;
/** Bumped only on account reset so an in-flight manual recheck ignores results from a previous account. */
let accountResetGeneration = 0;
let consecutiveBlockedBeacons = 0;
let blockedSource: PotentialAdBlockSource | null = null;
let lastBlockedBeaconUrl: string | null = null;
let inFlightVerify: { gen: number; promise: Promise<boolean> } | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(next: SponsoredAdBlockerState): void {
  if (
    state.detected === next.detected
    && state.checking === next.checking
    && state.stillBlocked === next.stillBlocked
    && state.recoveredNote === next.recoveredNote
  ) {
    return;
  }
  state = next;
  emit();
}

function browserIsOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

registerAccountOwnedCache("sponsored: ad-blocker state", () => {
  stateGeneration += 1;
  beaconGeneration += 1;
  accountResetGeneration += 1;
  consecutiveBlockedBeacons = 0;
  blockedSource = null;
  lastBlockedBeaconUrl = null;
  inFlightVerify = null;
  setState(INITIAL_STATE);
});

/** Inspect what tripped ad-blocker detection so in-place recheck validates the right transport. */
export function getSponsoredAdBlockDetails(): { source: PotentialAdBlockSource | null; beaconUrl: string | null } {
  return { source: blockedSource, beaconUrl: lastBlockedBeaconUrl };
}

/** Reset the consecutive blocked beacon counter whenever a Gravity impression beacon delivers. */
export function noteSponsoredBeaconDelivered(): void {
  beaconGeneration += 1;
  consecutiveBlockedBeacons = 0;
  if (blockedSource === "beacon") {
    stateGeneration += 1;
    blockedSource = null;
    lastBlockedBeaconUrl = null;
    inFlightVerify = null;
    if (!state.checking) setState(INITIAL_STATE);
  }
}

/** Clear ad-blocker detection (e.g. after a sponsored ad request succeeds). */
export function clearAdBlockDetected(source: PotentialAdBlockSource = "ad"): void {
  // Don't clear a Gravity-domain beacon block just because DAEX's own ad endpoint succeeded.
  if (source === "ad" && blockedSource === "beacon" && state.detected) return;
  stateGeneration += 1;
  beaconGeneration += 1;
  consecutiveBlockedBeacons = 0;
  blockedSource = null;
  lastBlockedBeaconUrl = null;
  inFlightVerify = null;
  if (!state.checking) setState(INITIAL_STATE);
}

/** Clear the post-recheck calm note once the user sends a message, unpauses, or dismisses it. */
export function clearAdBlockRecoveredNote(): void {
  if (state.recoveredNote === null) return;
  setState({ ...state, recoveredNote: null });
}

/**
 * Report a network failure on a sponsored request (`source: "ad"`) or
 * impression beacon (`source: "beacon"`). Always confirms DAEX's API is
 * reachable with a fresh `verifyReachable()` call right when the failure
 * happens, and guards against stale probe races with `stateGeneration`.
 */
export function reportPotentialAdBlock(
  verifyReachable?: () => Promise<boolean>,
  options?: { source?: PotentialAdBlockSource; beaconUrl?: string },
): Promise<boolean> {
  const source: PotentialAdBlockSource = options?.source ?? "ad";
  if (source === "beacon" && options?.beaconUrl) lastBlockedBeaconUrl = options.beaconUrl;
  if (!browserIsOnline() || !verifyReachable) return Promise.resolve(false);
  if (state.detected) return Promise.resolve(true);

  const gen = stateGeneration;
  const bGen = beaconGeneration;
  const verify = inFlightVerify && inFlightVerify.gen === gen
    ? inFlightVerify.promise
    : (() => {
        const promise = verifyReachable()
          .catch(() => false)
          .finally(() => {
            if (inFlightVerify?.promise === promise) inFlightVerify = null;
          });
        inFlightVerify = { gen, promise };
        return promise;
      })();

  return verify.then((reachable) => {
    if (gen !== stateGeneration || (source === "beacon" && bGen !== beaconGeneration) || !browserIsOnline()) return false;
    if (!reachable) {
      if (source === "beacon") consecutiveBlockedBeacons = 0;
      return false;
    }
    if (source === "beacon") {
      consecutiveBlockedBeacons += 1;
      if (consecutiveBlockedBeacons < CONSECUTIVE_BLOCKED_BEACONS_THRESHOLD) return false;
    }
    blockedSource = source;
    setState({ detected: true, checking: false, stillBlocked: false, recoveredNote: null });
    return true;
  });
}

/**
 * Re-test sponsored ad delivery in place (no full page reload) when the user
 * clicks "I turned it off — Continue".
 */
export async function recheckSponsoredAdBlock(testFn: () => Promise<RecheckAdBlockOutcome>): Promise<boolean> {
  const resetGen = accountResetGeneration;
  stateGeneration += 1;
  inFlightVerify = null;
  setState({ detected: state.detected, checking: true, stillBlocked: false, recoveredNote: null });
  const outcome = await testFn().catch((): RecheckAdBlockOutcome => false);
  if (resetGen !== accountResetGeneration) return false;
  stateGeneration += 1;
  consecutiveBlockedBeacons = 0;
  inFlightVerify = null;
  if (outcome === "needs_next_message") {
    blockedSource = null;
    lastBlockedBeaconUrl = null;
    setState({
      detected: false,
      checking: false,
      stillBlocked: false,
      recoveredNote: "Ad blocker is off — send your next message to resume!",
    });
    return true;
  }
  if (outcome) {
    blockedSource = null;
    lastBlockedBeaconUrl = null;
    setState(INITIAL_STATE);
    return true;
  }
  setState({ detected: true, checking: false, stillBlocked: true, recoveredNote: null });
  return false;
}

/** Seed ad-blocker state for browser preview fixtures (`?mockCloud=free-models-adblock`). */
export function setSponsoredAdBlockerPreview(detected: boolean): void {
  stateGeneration += 1;
  consecutiveBlockedBeacons = 0;
  blockedSource = detected ? "ad" : null;
  lastBlockedBeaconUrl = null;
  inFlightVerify = null;
  setState(detected ? { detected: true, checking: false, stillBlocked: false, recoveredNote: null } : INITIAL_STATE);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): SponsoredAdBlockerState {
  return state;
}

export function useSponsoredAdBlocker(): SponsoredAdBlockerState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

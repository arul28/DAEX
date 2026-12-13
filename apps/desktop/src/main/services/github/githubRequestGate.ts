import { callerIsBackground, callerSignal, callerStoppedWaitingError } from "../runtime/callerScope";

/**
 * How many GitHub requests one process sends at once, and how many of them
 * background work may spend per minute.
 *
 * Opening a pull request used to put about fourteen requests on the wire in
 * the same instant (its status, checks, reviews, comments, files, commits, CI
 * runs and each run's jobs), on top of whatever the poller was doing. GitHub
 * answers a burst like that more slowly, and its secondary rate limit is about
 * concurrency, not totals. Six matches what a browser opens to one host.
 *
 * A request holds its slot until GitHub's headers arrive; reading the body
 * happens outside it, so a slow download never holds up the next request.
 * Waiting requests go in the order they asked. Nothing that holds a slot
 * waits on another slot, so the gate cannot deadlock.
 */
export const GITHUB_MAX_REQUESTS_IN_FLIGHT = 6;

/**
 * Background work (the brain's own pollers and timers, focus catch-up: see
 * `callerScope.ts`) may spend at most this many counted requests in any
 * minute. A `304` is free on GitHub and gives its place back. The account has
 * 5,000 an hour (about 83 a minute) for everything: this keeps at most 1,800
 * of them for work nobody is waiting on, so what a person opens or refreshes
 * always has quota left. On 2026-11-28 an installed brain spent 50 to 99 a
 * minute on status refreshes with nobody at the screen.
 *
 * Over the ceiling a background request waits for a place; it is not refused.
 * A person's request never waits here, and a background one that a person
 * joins (a shared read) stops waiting at the next check.
 */
export const GITHUB_BACKGROUND_COUNTED_PER_MINUTE = 30;
const CEILING_WINDOW_MS = 60_000;
/** How often a waiting background request looks again whether a person joined it. */
const CEILING_RECHECK_MS = 1_000;

/**
 * Handed back by `acquireGithubRequestSlot`. Call it once GitHub's headers
 * are in (or the request failed). `uncounted`: GitHub did not charge the
 * request (a `304`, or it never reached GitHub), so it gives its place under
 * the ceiling back. Idempotent: only the first call counts.
 */
export type GithubRequestSlotRelease = (outcome?: { uncounted?: boolean }) => void;

let inFlight = 0;
const waiting: Array<() => void> = [];
/**
 * The counted background requests of the last minute, oldest first: each one
 * from when it took its place, then from when it got its slot and was sent,
 * so a request that queued for a slot still counts a full minute after it went.
 */
type BackgroundPlace = { at: number };
let backgroundSends: BackgroundPlace[] = [];
let now: () => number = Date.now;

function pruneBackgroundSends(at: number): void {
  const cutoff = at - CEILING_WINDOW_MS;
  let drop = 0;
  while (drop < backgroundSends.length && backgroundSends[drop]!.at <= cutoff) drop += 1;
  if (drop > 0) backgroundSends = backgroundSends.slice(drop);
}

/**
 * Waits until background work may send one more request (or the work is no
 * longer background). Resolves with the send's place in the window, or null
 * when it took none.
 */
function awaitBackgroundPlace(signal: AbortSignal | null | undefined): Promise<BackgroundPlace | null> {
  const tryTake = (): BackgroundPlace | null | false => {
    if (!callerIsBackground()) return null;
    const at = now();
    pruneBackgroundSends(at);
    if (backgroundSends.length >= GITHUB_BACKGROUND_COUNTED_PER_MINUTE) return false;
    const place = { at };
    backgroundSends.push(place);
    return place;
  };
  const first = tryTake();
  if (first !== false) return Promise.resolve(first);
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      if (timer) clearTimeout(timer);
      reject(signal!.reason);
    };
    const wait = (): void => {
      const oldest = backgroundSends[0];
      const untilFree = oldest == null ? CEILING_RECHECK_MS : oldest.at + CEILING_WINDOW_MS - now() + 1;
      timer = setTimeout(() => {
        timer = null;
        const taken = tryTake();
        if (taken === false) {
          wait();
          return;
        }
        signal?.removeEventListener("abort", onAbort);
        resolve(taken);
      }, Math.max(1, Math.min(CEILING_RECHECK_MS, untilFree)));
      timer.unref?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    wait();
  });
}

/**
 * Resolves with a release function once the request may be sent: a place
 * under the background ceiling (background work only, per the caller's scope:
 * `callerIsBackground`), then one of the six slots. A caller whose `signal`
 * aborts while it waits leaves the line and rejects with the signal's reason,
 * as `fetch` would.
 */
export async function acquireGithubRequestSlot(signal?: AbortSignal | null): Promise<GithubRequestSlotRelease> {
  if (signal?.aborted) throw signal.reason;
  const place = await awaitBackgroundPlace(signal);
  const givePlaceBack = (): void => {
    if (!place) return;
    const index = backgroundSends.indexOf(place);
    if (index >= 0) backgroundSends.splice(index, 1);
  };
  const grant = (): GithubRequestSlotRelease => {
    inFlight += 1;
    // Sent now: its minute starts here, newest in the window (also when it
    // queued so long its first stamp already left the window).
    if (place) {
      givePlaceBack();
      place.at = now();
      backgroundSends.push(place);
    }
    let released = false;
    return (outcome) => {
      if (released) return;
      released = true;
      if (outcome?.uncounted) givePlaceBack();
      inFlight -= 1;
      const next = waiting.shift();
      if (next) next();
    };
  };
  if (signal?.aborted) {
    givePlaceBack();
    throw signal.reason;
  }
  if (inFlight < GITHUB_MAX_REQUESTS_IN_FLIGHT) return grant();
  return await new Promise<GithubRequestSlotRelease>((resolve, reject) => {
    const onAbort = (): void => {
      const index = waiting.indexOf(admit);
      if (index >= 0) waiting.splice(index, 1);
      givePlaceBack();
      reject(signal!.reason);
    };
    const admit = (): void => {
      signal?.removeEventListener("abort", onAbort);
      resolve(grant());
    };
    waiting.push(admit);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Reads only: a GET, or a GraphQL query. A write (a REST write, a GraphQL
 * mutation) is something a person asked for and runs to its real outcome even
 * when the caller stopped waiting for the answer.
 */
function isGithubRead(input: string | URL, init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return true;
  if (method !== "POST") return false;
  let pathname: string;
  try {
    pathname = new URL(String(input)).pathname;
  } catch {
    return false;
  }
  // `/graphql` on github.com, `/api/graphql` on GitHub Enterprise Server.
  if (!pathname.endsWith("/graphql") || typeof init.body !== "string") return false;
  try {
    const query = (JSON.parse(init.body) as { query?: unknown }).query;
    return typeof query === "string" && !/^\s*mutation\b/.test(query);
  } catch {
    return false;
  }
}

/**
 * The signal a GitHub request runs under: its own, joined, for a read, by the
 * signal of the caller waiting on it (`callerScope.ts`). A client that stopped
 * waiting aborts the reads its call still had queued or on the wire.
 */
export function githubRequestSignal(input: string | URL, init: RequestInit): AbortSignal | null {
  return joinSignals(init.signal ?? null, readerCallerSignal(input, init));
}

/** The caller's signal, for a read; null for a write. */
function readerCallerSignal(input: string | URL, init: RequestInit): AbortSignal | null {
  return isGithubRead(input, init) ? callerSignal() : null;
}

function joinSignals(own: AbortSignal | null, caller: AbortSignal | null): AbortSignal | null {
  if (!caller) return own;
  if (!own) return caller;
  return AbortSignal.any([own, caller]);
}

/** A request the gate let through: see `admitGithubRequest`. */
export type GithubRequestAdmission = {
  /** What the request runs under: its own signal, joined by its caller's for a read. */
  signal: AbortSignal | null;
  /** GitHub answered with `status`; a `304` is free and gives its place back. */
  answered(status: number): void;
  /** No answer (a transport failure, an abort, or nothing was sent): GitHub did not charge it. */
  unanswered(): void;
  /** When the caller stopped waiting, the error the request fails with; else null. */
  callerGone(): Error | null;
};

/**
 * The gate as each GitHub service's `fetchGitHub` goes through it (the
 * desktop's `githubService.ts` and the brain's `headlessLinearServices.ts`):
 * the request's signal, its slot, and what GitHub charged for it. Rejects
 * with `callerStoppedWaitingError` when the caller left while it waited.
 */
export async function admitGithubRequest(input: string | URL, init: RequestInit): Promise<GithubRequestAdmission> {
  const caller = readerCallerSignal(input, init);
  const signal = joinSignals(init.signal ?? null, caller);
  // Only the caller leaving; the request's own deadline keeps its own reason.
  const callerGone = (): Error | null => (caller?.aborted ? callerStoppedWaitingError(caller.reason) : null);
  let release: GithubRequestSlotRelease;
  try {
    release = await acquireGithubRequestSlot(signal);
  } catch (error) {
    throw callerGone() ?? error;
  }
  return {
    signal,
    answered: (status) => release({ uncounted: status === 304 }),
    unanswered: () => release({ uncounted: true }),
    callerGone,
  };
}

/** What the gate holds right now, for the request budget and the bench. */
export function githubRequestGateState(): { inFlight: number; waiting: number; backgroundCountedLastMinute: number } {
  pruneBackgroundSends(now());
  return { inFlight, waiting: waiting.length, backgroundCountedLastMinute: backgroundSends.length };
}

/** Tests only: a clock, and an empty ceiling window. */
export function resetGithubRequestGateForTests(clock: () => number = Date.now): void {
  now = clock;
  backgroundSends = [];
}

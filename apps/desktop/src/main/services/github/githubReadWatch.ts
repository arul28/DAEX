import { AsyncLocalStorage } from "node:async_hooks";
import { callerBackgroundCheck, callerSignal, callerStoppedWaitingError, currentCallerScope, isCallerStoppedWaiting, runInCallerScope } from "../runtime/callerScope";
import type { GithubCredentialKeys } from "./githubCredentialHealth";
import type { GitHubRateLimitError } from "./githubRateLimit";

/**
 * What GitHub did during one read made of several requests: the refusals it
 * met, and which credentials GitHub answered or refused. A read that met a
 * refusal returned a degraded answer even when it resolved, so the PR read
 * cache must not keep it as the last good one; and a saved answer is replayed
 * only to the GitHub users who read it.
 *
 * The GitHub layer reports into the read in progress: the credential health
 * record for every answer and refusal, and `GitHubRateLimitError` for itself
 * (`noteGithubRefusal`). A read shared by several callers runs once, so each
 * caller that joins it must be handed what it saw: `joinGithubRead`.
 */
export type GithubReadSeen = {
  /** Refusals, including the ones a best-effort step inside the read swallowed. */
  refusals: GitHubRateLimitError[];
  /** The credentials whose requests GitHub answered. */
  answeredBy: GithubCredentialKeys[];
  /** The credentials GitHub refused, or that were cooling from a refusal when asked. */
  refusedBy: GithubCredentialKeys[];
};

export type GithubWatchedRead<T> = { value: T; seen: GithubReadSeen };

const readWatch = new AsyncLocalStorage<GithubReadSeen>();
/** Who GitHub was refusing when each refusal was thrown: a joiner of a refused read gets the same error. */
const refusedByOfRefusal = new WeakMap<object, readonly GithubCredentialKeys[]>();

function addCredential(list: GithubCredentialKeys[], keys: GithubCredentialKeys): void {
  if (keys.length > 0 && !list.some((known) => known.length === keys.length && known.every((key, index) => key === keys[index]))) {
    list.push(keys);
  }
}

/** Called by the credential health record for every answer. */
export function noteGithubCredentialAnswered(keys: GithubCredentialKeys): void {
  const watch = readWatch.getStore();
  if (watch) addCredential(watch.answeredBy, keys);
}

/** Called by the credential health record for every refusal, and every credential skipped as cooling from one. */
export function noteGithubCredentialRefused(keys: GithubCredentialKeys): void {
  const watch = readWatch.getStore();
  if (watch) addCredential(watch.refusedBy, keys);
}

/** Called by `GitHubRateLimitError` as it is made. */
export function noteGithubRefusal(refusal: GitHubRateLimitError): void {
  const watch = readWatch.getStore();
  refusedByOfRefusal.set(refusal, watch ? [...watch.refusedBy] : []);
  if (watch && !watch.refusals.includes(refusal)) watch.refusals.push(refusal);
}

/** The credentials GitHub was refusing when `error` was thrown; empty for any other error or outside a read. */
export function githubRefusedBy(error: unknown): readonly GithubCredentialKeys[] {
  return error !== null && typeof error === "object" ? refusedByOfRefusal.get(error) ?? [] : [];
}

export async function watchGithubRead<T>(read: () => Promise<T>): Promise<GithubWatchedRead<T>> {
  const seen: GithubReadSeen = { refusals: [], answeredBy: [], refusedBy: [] };
  const value = await readWatch.run(seen, read);
  return { value, seen };
}

/** Hands what another caller's read saw to the current read, as if it had run it. */
export function passGithubReadSeen(seen: GithubReadSeen): void {
  const watch = readWatch.getStore();
  if (!watch) return;
  for (const refusal of seen.refusals) if (!watch.refusals.includes(refusal)) watch.refusals.push(refusal);
  for (const keys of seen.answeredBy) addCredential(watch.answeredBy, keys);
  for (const keys of seen.refusedBy) addCredential(watch.refusedBy, keys);
}

/**
 * Everyone waiting on one shared read. The read runs under its own caller
 * scope (`callerScope.ts`), not the scope of whoever happened to start it:
 *
 * - it is cancelled only when every caller waiting on it has stopped waiting
 *   (one window closing must not fail the same read for another window), and
 *   never while a caller with no way to cancel waits;
 * - it is background work only while nobody but background work waits on it,
 *   so a person who opens a PR a poller is reading lifts the read out of the
 *   background ceiling at its next request.
 */
type SharedReadCallers = {
  controller: AbortController;
  /** Callers still waiting that can stop waiting. */
  cancellable: number;
  /** A caller with no signal waits: the read is never cancelled. */
  pinned: boolean;
  /**
   * Whether each waiting caller is background work, asked at each request:
   * a nested shared read's caller is its parent read, which a person may
   * join after the nested one started.
   */
  waiting: Set<() => boolean>;
};

/** By the promise every caller of one shared read is handed. */
const sharedReadCallers = new WeakMap<Promise<unknown>, SharedReadCallers>();

function startSharedRead<T>(read: () => Promise<T>): { callers: SharedReadCallers; run: () => Promise<GithubWatchedRead<T>> } {
  const callers: SharedReadCallers = { controller: new AbortController(), cancellable: 0, pinned: false, waiting: new Set() };
  return {
    callers,
    run: async () => {
      const watched = await runInCallerScope(
        { signal: callers.controller.signal, background: () => [...callers.waiting].every((background) => background()) },
        () => watchGithubRead(read),
      );
      // Every caller left mid-read: an inner helper may have turned the abort
      // into a partial answer (no required checks), which must not be kept.
      if (callers.controller.signal.aborted) throw callerStoppedWaitingError(callers.controller.signal.reason);
      return watched;
    },
  };
}

/** Counts the current caller in; returns how it leaves once it has its answer. */
function joinSharedReadCallers(callers: SharedReadCallers): () => void {
  const signal = currentCallerScope()?.signal ?? null;
  const background = callerBackgroundCheck();
  let present = true;
  callers.waiting.add(background);
  const leave = (): void => {
    if (!present) return;
    present = false;
    callers.waiting.delete(background);
  };
  if (!signal) {
    callers.pinned = true;
    return leave;
  }
  callers.cancellable += 1;
  const onAbort = (): void => {
    leave();
    callers.cancellable -= 1;
    if (callers.cancellable === 0 && !callers.pinned) callers.controller.abort(signal.reason);
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    signal.removeEventListener("abort", onAbort);
    if (present) callers.cancellable -= 1;
    leave();
  };
}

/**
 * One caller's turn at a read that may be shared. `share` either starts the
 * read (`start` runs `read` inside its own watch) or returns the watched read
 * already in flight or kept; either way this caller is handed what it saw, or
 * on failure the refusal it threw.
 */
export async function joinGithubRead<T>(
  share: (start: () => Promise<GithubWatchedRead<T>>) => Promise<GithubWatchedRead<T>>,
  read: () => Promise<T>,
): Promise<T> {
  let watched: GithubWatchedRead<T>;
  let started = null as SharedReadCallers | null;
  let leave: () => void = () => {};
  try {
    const shared = share(() => {
      const start = startSharedRead(read);
      started = start.callers;
      // Counted before the read runs: it may start a nested shared read
      // before its first await, and that one must see a person waiting.
      leave = joinSharedReadCallers(start.callers);
      return start.run();
    });
    let pending = shared;
    if (started) sharedReadCallers.set(shared, started);
    else {
      const callers = sharedReadCallers.get(shared);
      if (callers) leave = joinSharedReadCallers(callers);
      if (callers?.controller.signal.aborted) {
        // Its last caller left and it was cancelled, but it has not unwound
        // out of the cache yet, so it fails as cancelled: this caller (still
        // waiting) reads on its own instead of inheriting that abort.
        pending = shared.catch((error: unknown) => {
          if (!isCallerStoppedWaiting(error) || callerSignal()?.aborted) throw error;
          leave();
          const own = startSharedRead(read);
          leave = joinSharedReadCallers(own.callers);
          return own.run();
        });
      }
    }
    watched = await pending;
  } catch (error) {
    leave();
    // Only a `GitHubRateLimitError` was noted (`noteGithubRefusal`).
    if (error !== null && typeof error === "object" && refusedByOfRefusal.has(error)) {
      passGithubReadSeen({ refusals: [error as GitHubRateLimitError], answeredBy: [], refusedBy: [...githubRefusedBy(error)] });
    }
    throw error;
  }
  leave();
  passGithubReadSeen(watched.seen);
  return watched.value;
}

/**
 * `joinGithubRead` over a keyed promise cache (`createKeyedPromiseCache`):
 * one read per key in flight or kept, and an answer a refusal degraded is
 * forgotten once read (callers already waiting still get it, with its refusals).
 */
export function joinKeyedGithubRead<T>(
  cache: {
    read(key: string, load: () => Promise<GithubWatchedRead<T>>): Promise<unknown>;
    delete(key: string): void;
  },
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  return joinGithubRead((start) => cache.read(key, async () => {
    const watched = await start();
    if (watched.seen.refusals.length > 0) cache.delete(key);
    return watched;
  }) as Promise<GithubWatchedRead<T>>, read);
}

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who is waiting on the work in progress: the request a client sent, and
 * whether that client still wants the answer.
 *
 * The brain answers a client's call with work that fans out far from the RPC
 * layer (a PR read is a dozen GitHub requests, several of them shared with
 * other callers). When the client stopped waiting (its 30 s deadline, a closed
 * window, a machine that dropped off), nothing told that work, and it kept
 * spending the account's GitHub quota for minutes: one window sent 3,805
 * requests with no PRs page open.
 *
 * The RPC server runs each request inside a scope whose `signal` aborts when
 * the client sends `ade/requests/cancel` for it or its connection closes
 * (`apps/ade-cli/src/jsonrpc.ts`); the sync host does the same for a phone's
 * or a paired machine's command. The GitHub layer reads it for every read it
 * sends (`callerSignal`), so abandoned reads stop at the next request.
 * Writes never read it: a write the person asked for runs to its real outcome.
 * The one other reader is a long run that answers only its own caller and
 * changes nothing they own (`xcodebuild test`): see `requestSignal`.
 *
 * `background`: the work is not something a person is waiting on (a timer in
 * the brain, a focus catch-up). A client's call is a person's. Background GitHub requests share a
 * per-minute ceiling (`githubRequestGate.ts`); everything else is exempt.
 *
 * Work with no scope at all, in the brain, comes from the brain itself (its
 * pollers and timers), which is background by definition: the brain says so
 * at start (`treatUnscopedWorkAsBackground`). Elsewhere (the desktop's main
 * process, a one-shot CLI command) no scope means a person's own action.
 */
export type CallerScope = {
  signal: AbortSignal | null;
  /** The client's own request, kept when `signal` is taken away for a write. */
  request?: AbortSignal | null;
  /** Read at each request, so a person joining shared work lifts it out of the ceiling. */
  background: () => boolean;
  /**
   * False once the request that opened the scope has been answered. A timer
   * or poller started inside a request inherits its scope (that is how
   * `AsyncLocalStorage` works); after the answer it is the brain's own work,
   * neither cancelled with that request nor exempt from the ceiling.
   */
  live?: () => boolean;
};

const scopes = new AsyncLocalStorage<CallerScope>();
let unscopedIsBackground = false;

/** Called once by a long-running brain: work outside any caller's scope is its own, so background. */
export function treatUnscopedWorkAsBackground(value = true): void {
  unscopedIsBackground = value;
}

export function runInCallerScope<T>(scope: CallerScope, run: () => T): T {
  return scopes.run(scope, run);
}

/**
 * Runs `run` with the given signal and/or background flag, keeping the rest of
 * the current scope, including when it ends (`live`): a timer armed inside
 * `run` must not stay a person's work after the request is answered.
 */
export function runWithCaller<T>(
  options: { signal?: AbortSignal | null; background?: boolean | (() => boolean) },
  run: () => T,
): T {
  const current = liveScope(scopes.getStore());
  const { background } = options;
  const own = typeof background === "boolean" ? () => background : background;
  return scopes.run({
    signal: options.signal !== undefined ? options.signal : current?.signal ?? null,
    request: current?.request ?? null,
    background: own ?? current?.background ?? (() => unscopedIsBackground),
    live: current?.live,
  }, run);
}

/**
 * A client's request (an RPC call, a phone's command): a person's work, under
 * `signal`, in a scope that ends with the answer. What it leaves running
 * (a poller it armed) is the brain's own background work from then on.
 */
export async function runClientRequest<T>(signal: AbortSignal | null, run: () => T | Promise<T>): Promise<T> {
  let answered = false;
  try {
    return await scopes.run({ signal, request: signal, background: () => false, live: () => !answered }, run);
  } finally {
    answered = true;
  }
}

function liveScope(scope: CallerScope | undefined): CallerScope | null {
  if (!scope) return null;
  return !scope.live || scope.live() ? scope : null;
}

/** The scope of the work in progress, or null for the brain's own work. */
export function currentCallerScope(): CallerScope | null {
  return liveScope(scopes.getStore());
}

/** The signal of the caller waiting on the work in progress, or null. */
export function callerSignal(): AbortSignal | null {
  return currentCallerScope()?.signal ?? null;
}

/**
 * Aborts when the client that sent the request is gone or stopped waiting, also
 * inside a write, where `callerSignal` is null. Only for work whose one use is
 * its answer: stopping it must leave nothing half done. Null for a phone's or
 * web tab's write: that client can lose its socket, come back and ask for the
 * same command's outcome (`handleCommandEnvelope`), so it is never "gone".
 */
export function requestSignal(): AbortSignal | null {
  return currentCallerScope()?.request ?? null;
}

/**
 * `callerIsBackground` for the work in progress, asked later: the scope's own
 * flag is read each time, so a person joining that work is seen.
 */
export function callerBackgroundCheck(): () => boolean {
  const scope = currentCallerScope();
  if (!scope) {
    const unscoped = unscopedIsBackground;
    return () => unscoped;
  }
  return () => (liveScope(scope) ? scope.background() : unscopedIsBackground);
}

/**
 * Starts work several callers share (a GitHub status lookup) in its own scope:
 * no signal, so it runs to its end whoever stops waiting and an abandoned
 * caller never caches a failure; background work only while every caller
 * waiting on it is. `join` adds a later caller, so a person who joins a
 * poller's lookup lifts it out of the background ceiling at its next request.
 */
export function startSharedWork<T>(work: () => Promise<T>): { promise: Promise<T>; join(): Promise<T> } {
  const waiting = [callerBackgroundCheck()];
  const promise = scopes.run({ signal: null, background: () => waiting.every((check) => check()) }, work);
  return {
    promise,
    join: () => {
      waiting.push(callerBackgroundCheck());
      return promise;
    },
  };
}

/** True when no person waits on the work in progress. */
export function callerIsBackground(): boolean {
  const scope = currentCallerScope();
  return scope ? scope.background() : unscopedIsBackground;
}

const CALLER_STOPPED_WAITING = Symbol.for("ade.callerStoppedWaiting");

/**
 * The error a read fails with when its caller stopped waiting. Not a GitHub
 * failure: nothing that records GitHub's health (credential health, the PR
 * read backoff ladder) may count it, or a closed window would make the next
 * caller's reads replay an abort for minutes.
 */
export function callerStoppedWaitingError(reason: unknown): Error {
  const message = reason instanceof Error && reason.message
    ? reason.message
    : "The caller stopped waiting for this request.";
  const error = new Error(message, reason instanceof Error ? { cause: reason } : undefined);
  error.name = "AbortError";
  Object.defineProperty(error, CALLER_STOPPED_WAITING, { value: true, enumerable: false });
  return error;
}

export function isCallerStoppedWaiting(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && (error as Record<PropertyKey, unknown>)[CALLER_STOPPED_WAITING] === true,
  );
}

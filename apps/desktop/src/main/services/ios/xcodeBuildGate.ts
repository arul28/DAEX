/**
 * Process-wide serialization gate for `xcodebuild` builds and test runs,
 * plus shared AbortSignal helpers so superseded or disposed launches tear down
 * immediately instead of leaving orphaned compilers grinding in the background.
 *
 * One brain process serves every open project and every lane on the Mac.
 * Running overlapping 12-worker Swift compilations across lanes/projects starves
 * CPU and spikes memory; this FIFO gate serializes every `xcodebuild` invocation
 * process-wide while letting queued waiters abort cleanly before ever spawning.
 */

export type XcodeBuildGateSlotKind = "build" | "test";

export type XcodeBuildGateOwner = {
  kind: XcodeBuildGateSlotKind;
  label: string;
};

export type AcquireXcodeBuildGateOptions = {
  kind: XcodeBuildGateSlotKind;
  label: string;
  signal?: AbortSignal;
  /**
   * Invoked once when this caller must wait behind an active `xcodebuild`
   * (never called if the gate is granted immediately).
   */
  onWaiting?: (active: XcodeBuildGateOwner) => void;
};

export type XcodeTestRunClaim = {
  updateLabel: (label: string) => void;
  release: () => void;
};

export type XcodeBuildGate = {
  /** The active `xcodebuild` owner, or null when idle. */
  active(): XcodeBuildGateOwner | null;
  /** Number of callers currently waiting in the FIFO queue. */
  pendingCount(): number;
  /**
   * Acquire exclusive permission to run `xcodebuild`. Waiters are granted in
   * strict FIFO order. If `signal` is already aborted or aborts while queued,
   * rejects immediately with an `AbortError` and leaves the queue.
   */
  acquire(options: AcquireXcodeBuildGateOptions): Promise<() => void>;
  /** Active `xcodebuild test` claim across all projects in this process, if any. */
  activeTestRun(): { label: string } | null;
  /**
   * Claim the single process-wide `xcodebuild test` slot (`APPLE_TEST_RUN_BUSY`).
   * Returns null if another test run is already claimed anywhere in this process.
   */
  claimTestRun(label: string): XcodeTestRunClaim | null;
  /** Reset all state (intended for test isolation). */
  reset(): void;
};

export function makeAbortError(message: string, cause?: unknown): Error {
  const error = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || (error as { code?: unknown }).code === "ABORT_ERR";
}

export function abortErrorFromSignal(
  signal?: AbortSignal,
  fallbackMessage = "The operation was aborted.",
): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason.name === "AbortError" ? reason : makeAbortError(reason.message || fallbackMessage, reason);
  }
  const message = typeof reason === "string" && reason.trim() ? reason.trim() : fallbackMessage;
  return makeAbortError(message);
}

/**
 * Forward aborts from a long-lived parent signal (e.g. service `dispose`) to a
 * short-lived child controller, returning an unsubscribe callback so listeners
 * never accumulate on the parent signal.
 */
export function linkAbortSignal(parent: AbortSignal, child: AbortController): () => void {
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const onAbort = (): void => {
    child.abort(parent.reason);
  };
  parent.addEventListener("abort", onAbort, { once: true });
  return () => {
    parent.removeEventListener("abort", onAbort);
  };
}

/**
 * Race a promise against an `AbortSignal`, guaranteeing no listener leak on
 * normal completion and no unhandled rejection if the underlying promise settles
 * after abort.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  fallbackMessage = "The operation was aborted.",
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortErrorFromSignal(signal, fallbackMessage));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(abortErrorFromSignal(signal, fallbackMessage));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type QueuedWaiter = {
  kind: XcodeBuildGateSlotKind;
  label: string;
  signal?: AbortSignal;
  onAbort: () => void;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
};

export function createXcodeBuildGate(): XcodeBuildGate {
  let current: XcodeBuildGateOwner | null = null;
  let activeToken: symbol | null = null;
  const queue: QueuedWaiter[] = [];
  let testRun: { token: symbol; label: string } | null = null;

  const makeRelease = (token: symbol): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (activeToken !== token) return;
      while (queue.length > 0) {
        const next = queue.shift()!;
        next.signal?.removeEventListener("abort", next.onAbort);
        if (next.signal?.aborted) {
          next.reject(abortErrorFromSignal(next.signal, "Xcode build was cancelled while waiting in queue."));
          continue;
        }
        const nextToken = Symbol("xcodebuild-gate-slot");
        activeToken = nextToken;
        current = { kind: next.kind, label: next.label };
        next.resolve(makeRelease(nextToken));
        return;
      }
      activeToken = null;
      current = null;
    };
  };

  const acquire = (options: AcquireXcodeBuildGateOptions): Promise<() => void> => {
    if (options.signal?.aborted) {
      return Promise.reject(abortErrorFromSignal(options.signal, "Xcode build was cancelled before starting."));
    }
    if (!current) {
      const token = Symbol("xcodebuild-gate-slot");
      activeToken = token;
      current = { kind: options.kind, label: options.label };
      return Promise.resolve(makeRelease(token));
    }
    const activeOwner = { ...current };
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        kind: options.kind,
        label: options.label,
        signal: options.signal,
        resolve,
        reject,
        onAbort: () => {
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          reject(abortErrorFromSignal(options.signal, "Xcode build was cancelled while waiting in queue."));
        },
      };
      queue.push(waiter);
      options.signal?.addEventListener("abort", waiter.onAbort, { once: true });
      try {
        options.onWaiting?.(activeOwner);
      } catch {
        // Progress callback failures must not disrupt queue ownership.
      }
    });
  };

  const claimTestRun = (label: string): XcodeTestRunClaim | null => {
    if (testRun) return null;
    const token = Symbol("xcodebuild-test-claim");
    testRun = { token, label };
    let released = false;
    return {
      updateLabel: (nextLabel: string) => {
        if (released || testRun?.token !== token) return;
        testRun.label = nextLabel;
      },
      release: () => {
        if (released) return;
        released = true;
        if (testRun?.token === token) testRun = null;
      },
    };
  };

  const reset = (): void => {
    activeToken = null;
    current = null;
    testRun = null;
    while (queue.length > 0) {
      const waiter = queue.shift()!;
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.reject(makeAbortError("Xcode build gate was reset."));
    }
  };

  return {
    active: () => (current ? { ...current } : null),
    pendingCount: () => queue.length,
    acquire,
    activeTestRun: () => (testRun ? { label: testRun.label } : null),
    claimTestRun,
    reset,
  };
}

/** Process-wide default `xcodebuild` serialization gate shared by all projects and lanes. */
export const sharedXcodeBuildGate: XcodeBuildGate = createXcodeBuildGate();

/** Reset the process-wide `xcodebuild` gate and test-run claim (tests only). */
export function __testResetXcodeBuildGate(): void {
  sharedXcodeBuildGate.reset();
}

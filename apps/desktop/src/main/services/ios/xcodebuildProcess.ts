import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { destroyChildProcessStreams, signalChildProcessTree, signalProcessGroup } from "../shared/utils";
import { abortErrorFromSignal, linkAbortSignal, makeAbortError } from "./xcodeBuildGate";

/** What a streamed command keeps in memory of each stream for its error summary; the log file has all of it. */
const STREAMED_OUTPUT_KEEP_CHARS = 2_000_000;
const STALL_CHECK_MS = 15_000;
/** How much of the end of stderr `runCommandWithLimit` puts in its error message. */
const LIMITED_ERROR_STDERR_CHARS = 4_000;
/** From SIGTERM on abort/cancel to SIGKILL escalation on the detached process group. */
export const ABORT_SIGKILL_GRACE_MS = 5_000;
/** Bounded window after SIGKILL to confirm the process group actually exited before settling. */
export const POST_SIGKILL_CONFIRM_MS = 2_000;
const POST_SIGKILL_POLL_MS = 50;

/** A streamed command stopped because it printed nothing for its stall limit. */
export class StalledCommandError extends Error {
  readonly stalled = true;
}

export type DetachedChildTeardownHandle = {
  /** Signal the detached process group on POSIX, or fall back to child tree kill on Windows. */
  signal: (sig: NodeJS.Signals) => void;
  /**
   * Send SIGTERM, optionally destroy stdio streams, and escalate to SIGKILL
   * after `graceMs` unless the child/group exits first. Resolves once process
   * exit is confirmed or the bounded post-SIGKILL confirmation window expires.
   */
  abort: (abortOptions?: { graceMs?: number; destroyStreams?: boolean }) => Promise<void>;
  /** Cancel any armed timers and detach listeners on normal completion. */
  dispose: () => void;
};

function isPosixGroupGone(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    // Only ESRCH proves no process remains in the group; EPERM means at least
    // one process still exists (or permissions prevent signaling it).
    return (error as NodeJS.ErrnoException | null)?.code === "ESRCH";
  }
}

/**
 * Manage process-group signalling and PID-reuse-safe abort teardown for a child
 * spawned into its own group on POSIX (`detached: true`) or as a regular child
 * on Windows (`detached: false`).
 *
 * When the child exits cleanly on `SIGTERM` and its process group is empty,
 * the `SIGKILL` escalation timer is cancelled immediately so a later timer
 * tick can never signal a recycled PGID.
 */
export function createDetachedChildTeardown(
  child: ChildProcess,
  options: {
    ownGroup: boolean;
    graceMs?: number;
    postKillConfirmMs?: number;
    signalChildTree?: typeof signalChildProcessTree;
    onUnconfirmedTeardown?: (detail: { pid: number | null; ownGroup: boolean }) => void;
  },
): DetachedChildTeardownHandle {
  const {
    ownGroup,
    graceMs = ABORT_SIGKILL_GRACE_MS,
    postKillConfirmMs = POST_SIGKILL_CONFIRM_MS,
    signalChildTree = signalChildProcessTree,
    onUnconfirmedTeardown,
  } = options;
  let groupExited = false;
  let teardownSettled = false;
  let abortKillTimer: NodeJS.Timeout | null = null;
  let confirmInterval: NodeJS.Timeout | null = null;
  let confirmDeadlineTimer: NodeJS.Timeout | null = null;
  let teardownPromise: Promise<void> | null = null;
  let resolveTeardown: (() => void) | null = null;

  const clearTimers = (): void => {
    if (abortKillTimer) {
      clearTimeout(abortKillTimer);
      abortKillTimer = null;
    }
    if (confirmInterval) {
      clearInterval(confirmInterval);
      confirmInterval = null;
    }
    if (confirmDeadlineTimer) {
      clearTimeout(confirmDeadlineTimer);
      confirmDeadlineTimer = null;
    }
  };

  const isExitedNow = (): boolean => {
    if (!ownGroup) {
      return (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null;
    }
    const pid = child.pid;
    return typeof pid !== "number" || pid <= 0 || isPosixGroupGone(pid);
  };

  const finishTeardown = (confirmed: boolean): void => {
    if (teardownSettled) return;
    teardownSettled = true;
    if (confirmed) groupExited = true;
    clearTimers();
    child.off("exit", onChildExitOrClose);
    child.off("close", onChildExitOrClose);
    if (!confirmed) {
      onUnconfirmedTeardown?.({ pid: child.pid ?? null, ownGroup });
    }
    const resolve = resolveTeardown;
    resolveTeardown = null;
    resolve?.();
  };

  const onChildExitOrClose = (): void => {
    if (teardownSettled) return;
    if (groupExited || isExitedNow()) {
      finishTeardown(true);
    }
  };

  child.on("exit", onChildExitOrClose);
  child.on("close", onChildExitOrClose);

  const signal = (sig: NodeJS.Signals): void => {
    if (groupExited) return;
    if (ownGroup && typeof child.pid === "number" && child.pid > 0) {
      try {
        signalProcessGroup(child.pid, sig);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ESRCH" && ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null)) {
          finishTeardown(true);
          return;
        }
        // Group is unavailable, unpermitted, or not yet formed; fall back to child tree kill.
      }
    }
    try {
      signalChildTree(child, sig);
    } catch {
      // Process is already gone.
    }
  };

  const abort = (abortOptions?: { graceMs?: number; destroyStreams?: boolean }): Promise<void> => {
    const effectiveGraceMs = abortOptions?.graceMs ?? graceMs;
    const destroyStreams = abortOptions?.destroyStreams ?? true;
    if (teardownPromise) {
      if (destroyStreams) destroyChildProcessStreams(child);
      return teardownPromise;
    }
    if (teardownSettled) {
      if (destroyStreams) destroyChildProcessStreams(child);
      teardownPromise = Promise.resolve();
      return teardownPromise;
    }
    teardownPromise = new Promise<void>((resolve) => {
      resolveTeardown = resolve;
    });
    signal("SIGTERM");
    if (destroyStreams) destroyChildProcessStreams(child);
    if (groupExited || isExitedNow()) {
      finishTeardown(true);
      return teardownPromise;
    }
    abortKillTimer = setTimeout(() => {
      abortKillTimer = null;
      signal("SIGKILL");
      if (groupExited || isExitedNow()) {
        finishTeardown(true);
        return;
      }
      // Sending SIGKILL does not guarantee immediate kernel reaping; poll
      // briefly for confirmed exit before settling with an explicit warning.
      confirmInterval = setInterval(() => {
        if (isExitedNow()) finishTeardown(true);
      }, POST_SIGKILL_POLL_MS);
      confirmInterval.unref?.();
      confirmDeadlineTimer = setTimeout(() => {
        finishTeardown(isExitedNow());
      }, postKillConfirmMs);
      confirmDeadlineTimer.unref?.();
    }, effectiveGraceMs);
    abortKillTimer.unref?.();
    return teardownPromise;
  };

  const dispose = (): void => {
    clearTimers();
    child.off("exit", onChildExitOrClose);
    child.off("close", onChildExitOrClose);
    if (!teardownSettled) {
      teardownSettled = true;
      const resolve = resolveTeardown;
      resolveTeardown = null;
      resolve?.();
    }
  };

  return { signal, abort, dispose };
}

export type RunStreamedCommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stallTimeoutMs?: number;
  logPath?: string;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  spawnProcess?: typeof spawn;
  signalChildTree?: typeof signalChildProcessTree;
  /**
   * Called on mid-run abort or stall with a promise that resolves once the
   * aborted child group is confirmed exited or the post-`SIGKILL` confirmation
   * window finishes, so callers can hold shared build gates and DerivedData
   * locks during teardown.
   */
  onTeardownPending?: (done: Promise<void>) => void;
  /** Called if bounded `SIGKILL` teardown cannot confirm the process group exited. */
  onUnconfirmedTeardown?: (detail: { pid: number | null; ownGroup: boolean }) => void;
};

/**
 * `execFile`'s shape for one build that holds the Xcode gate: a time limit or
 * an abort ends the whole process group (SIGTERM, then SIGKILL), and the
 * promise settles only after that, so the gate is never held by, or given away
 * under, an xcodebuild that ignored SIGTERM.
 */
export async function runCommandWithLimit(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal } = {},
): Promise<{ stdout: string; stderr: string }> {
  const { timeout, signal, ...rest } = options;
  const limit = new AbortController();
  const unlink = signal ? linkAbortSignal(signal, limit) : null;
  const timer = timeout
    ? setTimeout(() => limit.abort(makeAbortError(`${command} did not finish in ${Math.round(timeout / 60_000)} minutes and was stopped.`)), timeout)
    : null;
  let teardown: Promise<void> | null = null;
  try {
    return await runStreamedCommand(command, args, {
      ...rest,
      signal: limit.signal,
      onTeardownPending: (done) => { teardown = done; },
    });
  } catch (error) {
    // `execFile` puts what the command said in its message; a caller may show only that.
    const { stderr } = error as { stderr?: string };
    if (error instanceof Error && !limit.signal.aborted && stderr) error.message += `\n${stderr.slice(-LIMITED_ERROR_STDERR_CHARS)}`;
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    unlink?.();
    await teardown;
  }
}

/**
 * Runs a long command, streaming its output to `logPath`, and stops it only
 * when it printed nothing for `stallTimeoutMs` or when `signal` aborts. Fails
 * like `execFile` does (`code`, `stdout`, `stderr`); a stop fails with a
 * `StalledCommandError` or an `AbortError`.
 */
export function runStreamedCommand(
  command: string,
  args: string[],
  options: RunStreamedCommandOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal?.aborted) {
    return Promise.reject(abortErrorFromSignal(options.signal, `Command aborted: ${command} ${args.join(" ")}`));
  }
  const spawner = options.spawnProcess ?? spawn;
  return new Promise((resolve, reject) => {
    let log: fs.WriteStream | null = null;
    // A log that could not be written is never named in the error: its output tail is shown instead.
    let logFailed = false;
    if (options.logPath) {
      try {
        fs.mkdirSync(path.dirname(options.logPath), { recursive: true });
        log = fs.createWriteStream(options.logPath, { flags: "w" });
        log.on("error", () => { log = null; logFailed = true; });
      } catch {
        log = null;
        logFailed = true;
      }
    }
    // Its own process group on macOS/Linux, so a stop reaches every tool the
    // build started (a compiler or script can outlive xcodebuild). Not
    // detached in effect: nothing here unrefs it, and the brain still waits on it.
    const ownGroup = (options.platform ?? process.platform) !== "win32";
    const child = spawner(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: ownGroup,
    });
    const teardown = createDetachedChildTeardown(child, {
      ownGroup,
      signalChildTree: options.signalChildTree,
      onUnconfirmedTeardown: options.onUnconfirmedTeardown,
    });
    // UTF-8 decoded across chunks: a character split between two reads stays whole.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    let stdout = "";
    let stderr = "";
    let lastOutputAt = Date.now();
    let stalled = false;
    let aborted = false;
    let stallForceCloseTimer: NodeJS.Timeout | null = null;
    const clearStallForceCloseTimer = (): void => {
      if (stallForceCloseTimer) {
        clearTimeout(stallForceCloseTimer);
        stallForceCloseTimer = null;
      }
    };
    // Trimmed only past twice the keep size, so a verbose build does not re-copy 2 MB per chunk.
    const keep = (text: string, chunk: string) => {
      const next = text + chunk;
      return next.length > STREAMED_OUTPUT_KEEP_CHARS * 2 ? next.slice(-STREAMED_OUTPUT_KEEP_CHARS) : next;
    };
    child.stdout?.on("data", (chunk: string) => { lastOutputAt = Date.now(); stdout = keep(stdout, chunk); log?.write(chunk); });
    child.stderr?.on("data", (chunk: string) => { lastOutputAt = Date.now(); stderr = keep(stderr, chunk); log?.write(chunk); });
    const stallTimer = options.stallTimeoutMs
      ? setInterval(() => {
        if (Date.now() - lastOutputAt < options.stallTimeoutMs!) return;
        if (stalled || aborted) return;
        stalled = true;
        // Keep SIGKILL scheduled and hold the caller's build gate until the
        // whole detached process group is actually gone, even if xcodebuild's
        // own pipes close while a background compiler or script stays alive.
        const pending = teardown.abort({ graceMs: 10_000, destroyStreams: false });
        options.onTeardownPending?.(pending);
        // A tool xcodebuild left behind can hold its output pipes open, so
        // `close` never comes: end the command anyway, or its launch lock and
        // DerivedData claim stay held.
        stallForceCloseTimer = setTimeout(() => {
          stallForceCloseTimer = null;
          destroyChildProcessStreams(child);
          finish(Object.assign(new StalledCommandError(`Command failed: ${command} ${args.join(" ")}`), { code: child.exitCode, signal: child.signalCode, killed: true }));
        }, 20_000);
        stallForceCloseTimer.unref?.();
      }, STALL_CHECK_MS)
      : null;
    stallTimer?.unref?.();
    let finished = false;
    const onAbort = (): void => {
      if (finished || aborted) return;
      aborted = true;
      clearStallForceCloseTimer();
      const pending = teardown.abort();
      options.onTeardownPending?.(pending);
      finish(Object.assign(
        abortErrorFromSignal(options.signal, `Command aborted: ${command} ${args.join(" ")}`),
        { code: child.exitCode, signal: child.signalCode, killed: true },
      ));
    };
    const finish = (error: Error | null) => {
      if (finished) return;
      finished = true;
      if (stallTimer) clearInterval(stallTimer);
      clearStallForceCloseTimer();
      options.signal?.removeEventListener("abort", onAbort);
      if (!aborted && !stalled) teardown.dispose();
      log?.end();
      const logPath = options.logPath && !logFailed ? { logPath: options.logPath } : {};
      if (error) reject(Object.assign(error, { stdout: stdout.slice(-STREAMED_OUTPUT_KEEP_CHARS), stderr: stderr.slice(-STREAMED_OUTPUT_KEEP_CHARS), ...logPath }));
      else resolve({ stdout, stderr });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      if (code === 0 && !stalled && !aborted) return finish(null);
      const message = `Command failed: ${command} ${args.join(" ")}`;
      finish(Object.assign(stalled ? new StalledCommandError(message) : new Error(message), { code, signal, killed: stalled || aborted || signal !== null }));
    });
  });
}

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { destroyChildProcessStreams, signalChildProcessTree, signalProcessGroup } from "../shared/utils";
import { abortErrorFromSignal } from "./xcodeBuildGate";

/** What a streamed command keeps in memory of each stream for its error summary; the log file has all of it. */
const STREAMED_OUTPUT_KEEP_CHARS = 2_000_000;
const STALL_CHECK_MS = 15_000;
/** From SIGTERM on abort/cancel to SIGKILL escalation on the detached process group. */
export const ABORT_SIGKILL_GRACE_MS = 5_000;

/** A streamed command stopped because it printed nothing for its stall limit. */
export class StalledCommandError extends Error {
  readonly stalled = true;
}

export type DetachedChildTeardownHandle = {
  /** Signal the detached process group on POSIX, or fall back to child tree kill on Windows. */
  signal: (sig: NodeJS.Signals) => void;
  /**
   * Send SIGTERM, optionally destroy stdio streams, and escalate to SIGKILL
   * after `graceMs` unless the child/group exits first. Resolves once teardown
   * settles.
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
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ESRCH" || code === "EPERM";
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
  options: { ownGroup: boolean; graceMs?: number },
): DetachedChildTeardownHandle {
  const { ownGroup, graceMs = ABORT_SIGKILL_GRACE_MS } = options;
  let groupExited = false;
  let abortKillTimer: NodeJS.Timeout | null = null;
  let teardownPromise: Promise<void> | null = null;
  let resolveTeardown: (() => void) | null = null;

  const clearAbortTimer = (): void => {
    if (abortKillTimer) {
      clearTimeout(abortKillTimer);
      abortKillTimer = null;
    }
  };

  const finishTeardown = (): void => {
    clearAbortTimer();
    child.off("exit", onChildExitOrClose);
    child.off("close", onChildExitOrClose);
    const resolve = resolveTeardown;
    resolveTeardown = null;
    resolve?.();
  };

  const onChildExitOrClose = (): void => {
    if (groupExited) {
      finishTeardown();
      return;
    }
    if (!ownGroup) {
      groupExited = true;
      finishTeardown();
      return;
    }
    const pid = child.pid;
    if (typeof pid !== "number" || pid <= 0 || isPosixGroupGone(pid)) {
      groupExited = true;
      finishTeardown();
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
        if ((code === "ESRCH" || code === "EPERM") && ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null)) {
          groupExited = true;
          finishTeardown();
          return;
        }
        // Group is unavailable or not yet formed; fall back to child tree kill.
      }
    }
    try {
      signalChildProcessTree(child, sig);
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
    teardownPromise = new Promise<void>((resolve) => {
      resolveTeardown = resolve;
    });
    signal("SIGTERM");
    if (destroyStreams) destroyChildProcessStreams(child);
    if (groupExited) {
      finishTeardown();
      return teardownPromise;
    }
    if (!ownGroup && ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null)) {
      groupExited = true;
      finishTeardown();
      return teardownPromise;
    }
    abortKillTimer = setTimeout(() => {
      abortKillTimer = null;
      signal("SIGKILL");
      groupExited = true;
      finishTeardown();
    }, effectiveGraceMs);
    abortKillTimer.unref?.();
    return teardownPromise;
  };

  const dispose = (): void => {
    finishTeardown();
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
  /**
   * Called on mid-run abort with a promise that resolves once the aborted child
   * group exits or the `SIGKILL` grace window finishes, so callers can hold
   * shared build gates and DerivedData locks during teardown.
   */
  onTeardownPending?: (done: Promise<void>) => void;
};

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
    const teardown = createDetachedChildTeardown(child, { ownGroup });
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

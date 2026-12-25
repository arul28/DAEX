import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../../shared/brand";
import { destroyChildProcessStreams, signalChildProcessTree, signalProcessGroup } from "../shared/utils";
import { abortErrorFromSignal, linkAbortSignal, makeAbortError } from "./xcodeBuildGate";

/** What a streamed command keeps in memory of each stream for its error summary; the log file has all of it. */
const STREAMED_OUTPUT_KEEP_CHARS = 2_000_000;
/**
 * An `xcodebuild` build runs as long as it prints or its compilers work, and is
 * stopped only after this long with neither (a hang): a fixed total cut off
 * healthy cold Release builds, which take over 10 minutes (10.4 on a Mac
 * Studio, 2026-12-08). The one limit for a simulator, Expo and release build.
 */
export const XCODEBUILD_STALL_MS = 15 * 60_000;
const STALL_CHECK_MS = 15_000;
/**
 * Processor time a quiet command's processes must use between two checks to
 * count as work: a tenth of one core. One Swift module or a link step of a
 * large app prints nothing for many minutes and uses a full core or more.
 */
const STALL_BUSY_CPU_MS = STALL_CHECK_MS / 10;
/** Work without output holds the stop off up to this many stall limits, so a tool in an endless loop ends too. */
const STALL_MAX_QUIET_LIMITS = 4;
const PROCESS_TIMES_TIMEOUT_MS = 5_000;
/** How much of the end of stderr `runCommandWithLimit` puts in its error message. */
const LIMITED_ERROR_STDERR_CHARS = 4_000;
/** From SIGTERM on abort/cancel to SIGKILL escalation on the detached process group. */
export const ABORT_SIGKILL_GRACE_MS = 5_000;
/** Bounded window after SIGKILL to confirm the process group actually exited before settling. */
export const POST_SIGKILL_CONFIRM_MS = 2_000;
const POST_SIGKILL_POLL_MS = 50;

/** A streamed command stopped because it printed nothing and did no work for its stall limit. */
export class StalledCommandError extends Error {
  readonly stalled = true;
  /** Why it was stopped, for a caller that writes its own message. */
  readonly reason: string;

  /** `busy`: it still used the processor, so it did not wait for an answer. */
  constructor(command: string, quietMs: number, readonly busy: boolean) {
    const reason = `printed nothing for ${Math.round(quietMs / 60_000)} minutes${busy ? "" : " and used no processor time"}`;
    super(`Command failed: ${command}\nIt ${reason}, so ${BRAND.NAME} stopped it as stuck.`);
    this.reason = reason;
  }
}

/** `ps` TIME (`12:03.45`, `1:02:03` or `2-01:02:03`) in milliseconds. */
function processTimeMs(text: string): number {
  const [clock = "", days = "0"] = text.split("-").reverse();
  const seconds = clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return (Number(days) * 86_400 + seconds) * 1_000;
}

/**
 * Processor time of a command and every process under it, by pid. `listing` is
 * `ps -A -o pid=,ppid=,pgid=,time=`. A tool whose parent already ended is
 * still found by its process group.
 */
export function processTreeCpuMs(listing: string, rootPid: number): Map<number, number> {
  const rows = listing.split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((fields) => fields.length === 4)
    .map(([pid, ppid, pgid, time]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), cpuMs: processTimeMs(time!) }));
  const childrenOf = new Map<number, typeof rows>();
  for (const row of rows) childrenOf.set(row.ppid, [...(childrenOf.get(row.ppid) ?? []), row]);
  const tree = new Map<number, number>();
  const pending = rows.filter((row) => row.pid === rootPid || row.pgid === rootPid);
  for (let row = pending.pop(); row; row = pending.pop()) {
    if (tree.has(row.pid)) continue;
    tree.set(row.pid, Number.isFinite(row.cpuMs) ? row.cpuMs : 0);
    pending.push(...(childrenOf.get(row.pid) ?? []));
  }
  return tree;
}

/** Null when the process table cannot be read (Windows has no `ps`): only output counts as work then. */
function readProcessTreeCpuMs(rootPid: number): Promise<Map<number, number> | null> {
  return new Promise((resolve) => {
    execFile(
      process.platform === "darwin" ? "/bin/ps" : "ps",
      ["-A", "-o", "pid=,ppid=,pgid=,time="],
      { timeout: PROCESS_TIMES_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? null : processTreeCpuMs(stdout, rootPid)),
    );
  });
}

/** What the tree used since `before`: a process that is new since then counts in full. */
function cpuUsedSince(before: Map<number, number>, now: Map<number, number>): number {
  let used = 0;
  for (const [pid, cpuMs] of now) used += Math.max(0, cpuMs - (before.get(pid) ?? 0));
  return used;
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
  /** Processor time of the command's processes, by pid; null when it cannot be read. */
  readTreeCpuMs?: (rootPid: number) => Promise<Map<number, number> | null>;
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
 * when `signal` aborts, or when it printed nothing for `stallTimeoutMs` and its
 * processes used no processor time in that time. Fails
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
    // Counted in checks, not from the clock: a Mac that sleeps in the middle of
    // a build must not find it stuck when it wakes.
    let quietMs = 0;
    let idleMs = 0;
    let cpuBefore: Map<number, number> | null = null;
    let stalled: StalledCommandError | null = null;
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
    // The next check comes less than a full step after this output, so it counts for nothing.
    const onOutput = (): void => { quietMs = idleMs = -STALL_CHECK_MS; cpuBefore = null; };
    child.stdout?.on("data", (chunk: string) => { onOutput(); stdout = keep(stdout, chunk); log?.write(chunk); });
    child.stderr?.on("data", (chunk: string) => { onOutput(); stderr = keep(stderr, chunk); log?.write(chunk); });
    // Read only while the command is quiet; the answer counts at the next check.
    const checkCpu = async (rootPid: number): Promise<void> => {
      const now = await (options.readTreeCpuMs ?? readProcessTreeCpuMs)(rootPid);
      if (!now) return;
      if (cpuBefore && cpuUsedSince(cpuBefore, now) >= STALL_BUSY_CPU_MS) idleMs = Math.min(idleMs, 0);
      cpuBefore = now;
    };
    const stallTimer = options.stallTimeoutMs
      ? setInterval(() => {
        if (stalled || aborted) return;
        quietMs += STALL_CHECK_MS;
        idleMs += STALL_CHECK_MS;
        const idle = idleMs >= options.stallTimeoutMs!;
        if (!idle && quietMs < options.stallTimeoutMs! * STALL_MAX_QUIET_LIMITS) {
          if (ownGroup && quietMs > 0 && child.pid) void checkCpu(child.pid);
          return;
        }
        stalled = new StalledCommandError(`${command} ${args.join(" ")}`, quietMs, !idle);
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
          finish(Object.assign(stalled!, { code: child.exitCode, signal: child.signalCode, killed: true }));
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
      finish(Object.assign(
        stalled ?? new Error(`Command failed: ${command} ${args.join(" ")}`),
        { code, signal, killed: Boolean(stalled) || aborted || signal !== null },
      ));
    });
  });
}

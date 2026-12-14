/**
 * Child process helpers: spawn a command and collect its output, and signal or
 * end a whole process tree. A module of its own so the boot shim
 * (`bootShimEntry.ts`) can use `spawnAsync` without the rest of `utils.ts`:
 * every source file the boot shim bundles is part of the shell's
 * `shellNativeHash` (scripts/release-tools/layers/shell-compat.mjs).
 * `utils.ts` re-exports all of it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { offThreadSpawnEnabled, spawnOffThread } from "./offThreadSpawn";
import { isWindowsCmdCommandNotFound, resolveCliSpawnInvocation, terminateProcessTree } from "./processExecution";

/**
 * `exitCode`/`signalCode` are part of the contract, not incidental: they are the
 * PID-reuse guard in `signalChildProcessTree`. A caller that hands over an
 * object without them would defeat that guard silently, so the type demands
 * them.
 */
type KillableChildProcess = Pick<
  ChildProcess,
  "pid" | "kill" | "stdin" | "stdout" | "stderr" | "exitCode" | "signalCode"
>;

function isValidPid(pid: number | null | undefined): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/**
 * POSIX `kill(-pid, signal)` for the process group `pid` leads.
 *
 * `-1` is not a group: `kill(-1, …)` signals every process this user may
 * signal — the desktop, the brain, every agent, every terminal — and `-0` is
 * the caller's own group. A pid of 1 or 0 only reaches here from a test fake,
 * a stale ledger, or a parse bug, and each of those has ended every process
 * the developer owned elsewhere. So a pid below 2 (or not an integer) is
 * refused with the same ESRCH a group that already exited throws, which every
 * caller already handles by falling back to signalling the pid itself.
 */
export function signalProcessGroup(
  pid: number,
  signal: NodeJS.Signals | 0,
  kill: (pid: number, signal: NodeJS.Signals | 0) => unknown = process.kill.bind(process),
): void {
  if (!Number.isInteger(pid) || pid < 2) {
    const error = new Error(`Refusing to signal process group ${pid}`) as NodeJS.ErrnoException;
    error.code = "ESRCH";
    throw error;
  }
  kill(-pid, signal);
}

export function destroyChildProcessStreams(child: Pick<KillableChildProcess, "stdin" | "stdout" | "stderr"> | null | undefined): void {
  if (!child) return;
  try {
    child.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
}

/**
 * Signal a process tree instead of just the direct child.
 *
 * On Unix-like systems, the child is spawned into its own process group and we
 * signal the entire group. On Windows, `taskkill /T` is the closest equivalent.
 *
 * Windows note: `taskkill`'s exit code is not evidence that the tree died, in
 * either direction. Without `/F` it asks each window to close, so a windowless
 * console process reports 128 ("no running instance") while its children are
 * very much alive; a 0 only means the requests were dispatched. Treating 0 as
 * success used to skip the direct-child fallback entirely, and the fallback is
 * itself only a partial answer — `child.kill()` is `TerminateProcess` on the
 * leader alone and never touches descendants. So we always do both.
 *
 * The tree kill passes `/F` for EVERY signal, including SIGTERM. Deferring the
 * force to the caller's SIGKILL escalation cannot work: measured on Windows 11,
 * a non-forced `taskkill /PID <leader> /T` against a windowless console process
 * exits 128 and kills nothing, then `child.kill("SIGTERM")` — which is a plain
 * `TerminateProcess` on Windows, not a catchable signal — removes the leader.
 * By the time the escalation runs, `taskkill /PID <leader> /T /F` reports
 * `ERROR: The process "<pid>" not found.` and the descendants are unreachable
 * forever. Nothing is lost by forcing immediately, because the leader never had
 * a graceful path on Windows to begin with. This matches `terminateProcessTree`
 * in ./processExecution, which always forces for the same reason.
 *
 * An already-exited child is refused outright. This is the PID-reuse guard, not
 * an optimization: once Node reports `exitCode`/`signalCode` the pid has been
 * reaped and Windows recycles pids aggressively, so `taskkill /PID <pid> /T /F`
 * would force-kill whatever process now holds that number — and its whole tree.
 * The guard is unconditional rather than win32-only because `process.kill(-pid)`
 * against a recycled process group is the same hazard on POSIX; there is nothing
 * left to signal on either platform.
 */
export function signalChildProcessTree(child: KillableChildProcess, signal: NodeJS.Signals): boolean {
  // Coalesce through `?? null`: an ABSENT field means "not tracked", not
  // "already exited". A bare `!== null` reads `undefined` as exited and refuses
  // to kill, which silently leaks the whole tree — the exact failure this
  // function exists to prevent, and the more dangerous direction of the two.
  // Handles reach here through `as unknown as ChildProcess` casts that the type
  // cannot police, so only an explicit non-null value counts as proof the pid
  // was reaped.
  if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return false;
  // The tree first, the child once `taskkill` is done, without blocking the
  // event loop: the same Windows kill as `terminateProcessTree`.
  if (process.platform === "win32") return terminateProcessTree(child, signal);
  const pid = child.pid ?? null;

  if (isValidPid(pid)) {
    try {
      signalProcessGroup(pid, signal);
      return true;
    } catch {
      // fall through to direct child signaling
    }
  }

  try {
    if (child.kill(signal)) return true;
  } catch {
    // fall through to PID signaling below
  }

  if (isValidPid(pid)) {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * SIGTERM now, SIGKILL after `killAfterMs` if the child is still there.
 *
 * The delayed kill is safe against pid reuse because it re-reads the LIVE
 * `child` object: `signalChildProcessTree` refuses an exited child, so a child
 * that went away inside the grace window is never force-killed by pid — which
 * matters because 1.5s is ample time for Windows to hand that pid to someone
 * else. Callers that keep the returned timer should clear it on exit anyway, so
 * the timer does not hold the event loop open.
 */
export function terminateChildProcessTree(
  child: KillableChildProcess,
  previousKillTimer: NodeJS.Timeout | null = null,
  killAfterMs = 1_500,
): NodeJS.Timeout {
  if (previousKillTimer) {
    clearTimeout(previousKillTimer);
  }
  signalChildProcessTree(child, "SIGTERM");
  return setTimeout(() => {
    signalChildProcessTree(child, "SIGKILL");
  }, killAfterMs);
}

export type SpawnAsyncResult = {
  /** Exit code, or null when the process never ran, was killed, or timed out. */
  status: number | null;
  stdout: string;
  stderr: string;
  /**
   * Why `status` is null or the command was missing: the spawn error's message
   * (with its code, e.g. ENOENT/EINVAL), a timeout, or cmd.exe's "not
   * recognized" report. Absent on a normal exit.
   */
  error?: string;
  /**
   * The command does not exist: an ENOENT spawn error, or on Windows the
   * `cmd.exe` wrapper's "is not recognized" exit (which otherwise looks like an
   * ordinary exit 1).
   */
  notFound?: boolean;
  timedOut?: boolean;
};

/** Spawn a child process and collect stdout/stderr with a timeout. */
export function spawnAsync(
  command: string,
  args: string[],
  opts?: { timeout?: number; maxOutputBytes?: number; cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<SpawnAsyncResult> {
  return new Promise((resolve) => {
    try {
      const invocation = resolveCliSpawnInvocation(command, args, opts?.env);
      const wrappedInCmd = invocation.command !== command && invocation.windowsVerbatimArguments === true;
      const child = offThreadSpawnEnabled()
        ? (spawnOffThread(invocation.command, invocation.args, {
            ...(opts?.cwd ? { cwd: opts.cwd } : {}),
            ...(opts?.env ? { env: opts.env } : {}),
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          }) as unknown as ChildProcess)
        : spawn(invocation.command, invocation.args, {
            stdio: ["ignore", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
            windowsHide: true,
            ...(opts?.cwd ? { cwd: opts.cwd } : {}),
            ...(opts?.env ? { env: opts.env } : {}),
          });
      let stdout = "";
      let stderr = "";
      const limit = opts?.maxOutputBytes ?? 10_000;
      const timeoutMs = opts?.timeout ?? 5_000;
      let timeoutHandle: NodeJS.Timeout | null = null;
      let hardResolveHandle: NodeJS.Timeout | null = null;
      let killEscalationHandle: NodeJS.Timeout | null = null;
      let settled = false;
      let timedOut = false;
      const settle = (status: number | null, spawnError?: NodeJS.ErrnoException): void => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (hardResolveHandle) clearTimeout(hardResolveHandle);
        if (killEscalationHandle) clearTimeout(killEscalationHandle);
        destroyChildProcessStreams(child);
        // A timed-out child is reported as null whatever it exited with: on
        // Windows the tree kill makes it exit 1, which read as a real failure.
        const result: SpawnAsyncResult = { status: timedOut ? null : status, stdout, stderr };
        if (spawnError) {
          result.error = describeSpawnError(spawnError);
          if (spawnError.code === "ENOENT") result.notFound = true;
        } else if (timedOut) {
          result.timedOut = true;
          result.error = `timed out after ${timeoutMs} ms`;
        } else if (wrappedInCmd && isWindowsCmdCommandNotFound(status, stderr)) {
          result.notFound = true;
          result.error = stderr.trim().split(/\r?\n/)[0] ?? "command not found";
        }
        resolve(result);
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8").slice(0, Math.max(0, limit - stdout.length));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8").slice(0, Math.max(0, limit - stderr.length));
      });
      child.once("error", (error: NodeJS.ErrnoException) => settle(null, error));
      child.once("close", (code) => settle(code));
      timeoutHandle = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        // Retain the SIGKILL escalation timer so we can clear it if the
        // SIGTERM induces a clean exit before the kill window elapses.
        killEscalationHandle = terminateChildProcessTree(child, null, 1_500);
        hardResolveHandle = setTimeout(() => settle(null), 5_000);
      }, timeoutMs);
    } catch (error) {
      const spawnError = error as NodeJS.ErrnoException;
      resolve({
        status: null,
        stdout: "",
        stderr: "",
        error: describeSpawnError(spawnError),
        ...(spawnError?.code === "ENOENT" ? { notFound: true } : {}),
      });
    }
  });
}

function describeSpawnError(error: NodeJS.ErrnoException | null | undefined): string {
  const message = error instanceof Error ? error.message : String(error ?? "spawn failed");
  const code = typeof error?.code === "string" ? error.code : null;
  return code && !message.includes(code) ? `${code}: ${message}` : message;
}

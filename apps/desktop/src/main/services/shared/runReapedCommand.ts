import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { KILLED_OUTPUT_WAIT_MS, watchCommandEnd } from "./commandEnd";
import { offThreadSpawnEnabled, spawnOffThread } from "./offThreadSpawn";
import { terminateProcessTree } from "./processExecution";
import { signalProcessGroup } from "./utils";

/** A helper that left the group (or, on Windows, outlived the command) can hold the output open: this long without a new line ends the command. */
const LEFT_OUTPUT_QUIET_MS = 2_000;

export type ReapedCommandResult = {
  /** The exit code, or null when the command never ran, timed out, or overran maxBuffer. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the command could not start, timed out, or overran maxBuffer. */
  error: Error | null;
};

/**
 * Run a short CLI and make sure nothing it started outlives it.
 *
 * `gh` reads its token through `/usr/bin/security`. When the keychain does not
 * answer (a locked keychain waiting on a password dialog), gh gives up after
 * 3 s and exits, but the `security` it started keeps waiting, and a timeout
 * that kills only gh leaves it too. Every poll then adds one stuck process;
 * on 2026-11-01 that filled the Mac's per-user process limit and nothing,
 * not even SSH, could start.
 *
 * On POSIX the command leads its own process group, and the group is killed
 * when the command exits or times out, so a helper it left behind goes with
 * it. On Windows a timeout kills the tree with taskkill; gh reads Credential
 * Manager in-process there, so a normal exit leaves nothing behind. A process
 * out of reach (its own group; on Windows, any left after a normal exit) is
 * not waited for: the command's own result comes after 2 quiet seconds.
 */
export function runReapedCommand(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBuffer?: number;
    /** A `cmd.exe /d /s /c "…"` line (`resolveWindowsCmdLineInvocation`). */
    windowsVerbatimArguments?: boolean;
    /**
     * Signal sent when `timeoutMs` elapses. Default `"SIGKILL"` reaps the
     * process group immediately. Pass `"SIGTERM"` for commands (like
     * `gh auth token`) that deliberately trap SIGTERM while rotating a
     * single-use refresh token so a timeout never kills them mid-exchange;
     * normal exit still reaps any helper left in the process group.
     */
    timeoutSignal?: "SIGKILL" | "SIGTERM";
    /** Ends the command, and everything it started, when this aborts. */
    signal?: AbortSignal;
  },
): Promise<ReapedCommandResult> {
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  // On Windows the spawn itself runs off the event loop. Graceful SIGTERM
  // timeouts (e.g. `gh auth token` v2.108+) are handled here on the main
  // thread: no immediate kill, then the 130 s hard reap via killTree, so
  // off-thread spawn preserves an in-flight rotating refresh exchange.
  const offThread = offThreadSpawnEnabled();
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      const spawnOptions = {
        cwd: options.cwd,
        env: options.env ?? process.env,
        ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      };
      child = offThread
        ? (spawnOffThread(command, args, spawnOptions) as unknown as ChildProcess)
        : spawn(command, [...args], {
            ...spawnOptions,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            // Its own process group, so the group kill below reaches its helpers.
            // Never on Windows: there it would start the command with no console.
            detached: process.platform !== "win32",
          });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let failure: Error | null = null;
    let timedOut = false;
    let reaped = false;
    let hardReapTimer: ReturnType<typeof setTimeout> | null = null;
    let overrunTimer: ReturnType<typeof setTimeout> | undefined;

    const clearHardReapTimer = () => {
      if (!hardReapTimer) return;
      clearTimeout(hardReapTimer);
      hardReapTimer = null;
    };

    const reap = () => {
      clearHardReapTimer();
      if (reaped) return;
      reaped = true;
      if (process.platform === "win32") {
        terminateProcessTree(child, "SIGKILL");
        return;
      }
      // Right at exit, before the pid can be handed out again: a group with a
      // live member keeps its id reserved, and an empty one answers ESRCH.
      if (typeof child.pid === "number") {
        try {
          signalProcessGroup(child.pid, "SIGKILL");
        } catch {
          // The group is already empty.
        }
      }
    };
    const finish = (exitCode: number | null, error: Error | null) => {
      clearTimeout(timer);
      clearTimeout(overrunTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        error,
      });
    };
    const fail = (error: Error, graceful = false) => {
      failure ??= error;
      if (graceful) {
        // Polite SIGTERM on POSIX lets commands like `gh auth token` finish an
        // in-flight refresh exchange instead of losing a single-use refresh
        // token. On Windows, `child.kill()` / `taskkill /F` is untrappable
        // `TerminateProcess`, so we let the process settle on its own up to the
        // 130 s safety-net reap (cancelled immediately on normal exit).
        if (process.platform !== "win32" && typeof child.pid === "number") {
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
        }
        if (!reaped && !hardReapTimer) {
          hardReapTimer = setTimeout(reap, 130_000);
          hardReapTimer.unref?.();
        }
        return;
      }
      reap();
    };
    const timer = setTimeout(() => {
      // The command itself is done, only a helper still prints: its own result counts.
      if (watch.stopWaiting()) return;
      // An output overrun came first: that is the failure, and its kill is already sent.
      timedOut = failure === null;
      if (timedOut) fail(new Error(`${command} timed out after ${options.timeoutMs} ms`), options.timeoutSignal === "SIGTERM");
      // Settle now: a helper that moved to another group could hold the pipes
      // open, and the caller's deadline is the deadline.
      watch.endNow();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, options.timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      if (watch.stopWaiting()) return;
      fail(new Error(`${command} was stopped`));
      watch.endNow();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    // Per stream, as execFile counts maxBuffer.
    const collect = (sink: Buffer[]) => {
      let bytes = 0;
      return (data: Buffer) => {
        if (failure) return;
        bytes += data.length;
        if (bytes > maxBuffer) {
          fail(new Error(`${command} output exceeded maxBuffer (${maxBuffer} bytes)`));
          // Killed, so what still prints is not waited for, nor an exit that does not come.
          if (!watch.stopWaiting()) overrunTimer = setTimeout(() => watch.endNow(), KILLED_OUTPUT_WAIT_MS);
          return;
        }
        sink.push(data);
      };
    };
    // Once: a process left behind keeps the child object, and all this closure holds, in memory.
    child.once("exit", reap);
    const watch = watchCommandEnd(child, {
      quietMs: LEFT_OUTPUT_QUIET_MS,
      onStdout: collect(stdout),
      onStderr: collect(stderr),
      onError: (error) => finish(null, error),
      onEnd: ({ code }) => finish(failure ? null : code, failure),
    });
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * {@link runReapedCommand} for callers that want stdout or a thrown error, as
 * `execFile` gave them: a failed start, a timeout and a non-zero exit all throw.
 */
export async function runReapedCommandStdout(
  command: string,
  args: readonly string[],
  options: Parameters<typeof runReapedCommand>[2],
): Promise<string> {
  const result = await runReapedCommand(command, args, options);
  if (result.error) throw result.error;
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `${path.basename(command)} exited with code ${result.exitCode ?? "unknown"}`);
  }
  return result.stdout;
}

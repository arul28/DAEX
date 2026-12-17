import type * as ptyNs from "node-pty";
import type { Logger } from "../logging/logger";
import { killWindowsProcessTree, killWindowsProcessTreeAsync, signalProcessGroup } from "../shared/processExecution";
import { createSupervisedPtyLoader, type HostedPty } from "./supervisedPtyHost";

type PtySpawner = Pick<typeof ptyNs, "spawn">;

let hostedLoader: ReturnType<typeof createSupervisedPtyLoader> | null = null;
/** The host reports to the last logger a caller handed in; a sign-in has none of its own. */
let hostLogger: Logger | null = null;
const forwardingLogger: Logger = {
  debug: (event, meta) => hostLogger?.debug(event, meta),
  info: (event, meta) => hostLogger?.info(event, meta),
  warn: (event, meta) => hostLogger?.warn(event, meta),
  error: (event, meta) => hostLogger?.error(event, meta),
};

/**
 * The node-pty the brain uses for its own background PTYs: the Claude CLI
 * `/usage` probe and terminal-free CLI sign-ins. Null when
 * ADE_DISABLE_SUPERVISED_PTY_HOST=1 keeps node-pty in this process, as it does
 * for terminals; the caller then loads node-pty itself.
 *
 * On Windows, node-pty's `spawn` builds the ConPTY and starts the process
 * synchronously on the calling thread; on a busy machine that took seconds, and
 * a background probe froze the brain (Sentry ADE-BRAIN-AX). So these PTYs run
 * in a supervised PTY host process. The host is the machine's own, not a
 * project window's, so a machine-wide poller or sign-in can use it from any
 * runtime. It stops once its last PTY ends.
 */
export function hostedPtySpawner(logger?: Logger): PtySpawner | null {
  if (process.env.ADE_DISABLE_SUPERVISED_PTY_HOST === "1") return null;
  if (logger) hostLogger = logger;
  hostedLoader ??= createSupervisedPtyLoader({ logger: forwardingLogger });
  return hostedLoader();
}

/** Settles when a PTY from `hostedPtySpawner` has started; at once for an in-process PTY. */
export function backgroundPtyReady(pty: Pick<ptyNs.IPty, "pid">): Promise<void> {
  return (pty as Partial<HostedPty>).__adePtyHostReady ?? Promise.resolve();
}

/**
 * Ends a background PTY and what it started. A hosted PTY is ended by its host,
 * which on Windows runs `taskkill /T` before node-pty's kill() (that kill ends
 * only the ConPTY leader); a PTY the host has not started yet is ended once it
 * starts. When this process exits, the host ends every PTY it holds. An
 * in-process PTY on Windows gets the same tree-first order here; `sync` is for
 * process exit, which cannot wait for a promise.
 */
export function stopBackgroundPty(
  pty: Pick<ptyNs.IPty, "pid" | "kill">,
  options: { logger?: Logger; sync?: boolean } = {},
): void {
  const hosted = pty as Partial<HostedPty>;
  if (hosted.__adePtyHostReady && hosted.disposeFromParent) {
    const dispose = hosted.disposeFromParent.bind(pty);
    hosted.__adePtyHostReady.then(dispose, () => {});
    return;
  }
  const kill = () => {
    try {
      pty.kill();
    } catch {
      // Already exited.
    }
  };
  if (process.platform !== "win32" || !(pty.pid > 0)) {
    if (process.platform !== "win32" && typeof pty.pid === "number") {
      try {
        signalProcessGroup(pty.pid, "SIGTERM");
      } catch {
        // Group may not be led by pty.pid; fall through to pty.kill().
      }
    }
    kill();
  } else if (options.sync) {
    killWindowsProcessTree(pty.pid);
    kill();
  } else {
    void killWindowsProcessTreeAsync(pty.pid, (detail) => {
      options.logger?.warn("pty.background_tree_kill_failed", {
        pid: detail.pid,
        status: detail.status,
        stderr: detail.stderr,
      });
    }).finally(kill);
  }
}

import type * as ptyNs from "node-pty";
import type { Logger } from "../logging/logger";
import { loadNodePty } from "../shared/lazyPackages";
import { killWindowsProcessTreeAsync } from "../shared/processExecution";
import { createSupervisedPtyLoader, type HostedPty } from "./supervisedPtyHost";

type PtySpawner = Pick<typeof ptyNs, "spawn">;

let hostedLoader: ReturnType<typeof createSupervisedPtyLoader> | null = null;

/**
 * The node-pty the brain uses for its own background PTYs, such as the Claude
 * CLI `/usage` probe.
 *
 * On Windows, node-pty's `spawn` builds the ConPTY and starts the process
 * synchronously on the calling thread; on a busy machine that took seconds, and
 * a background probe froze the brain (Sentry ADE-BRAIN-AX). So these PTYs run
 * in a supervised PTY host process. The host is the machine's own, not a
 * project window's, so a machine-wide poller can use it from any runtime. It
 * stops once its last PTY ends. ADE_DISABLE_SUPERVISED_PTY_HOST=1 keeps
 * node-pty in this process, as it does for terminals.
 */
export async function loadBackgroundPty(logger: Logger): Promise<PtySpawner> {
  if (process.env.ADE_DISABLE_SUPERVISED_PTY_HOST === "1") return await loadNodePty();
  hostedLoader ??= createSupervisedPtyLoader({ logger });
  return hostedLoader();
}

/** Settles when a PTY from `loadBackgroundPty` has started; at once for an in-process PTY. */
export function backgroundPtyReady(pty: ptyNs.IPty): Promise<void> {
  return (pty as Partial<HostedPty>).__adePtyHostReady ?? Promise.resolve();
}

/**
 * Ends a background PTY and what it started. A hosted PTY is ended by its host,
 * which on Windows runs `taskkill /T` before node-pty's kill() (that kill ends
 * only the ConPTY leader); a PTY the host has not started yet is ended once it
 * starts. An in-process PTY on Windows gets the same tree-first order here.
 */
export function stopBackgroundPty(pty: ptyNs.IPty, logger: Logger): void {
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
    kill();
    return;
  }
  void killWindowsProcessTreeAsync(pty.pid, (detail) => {
    logger.warn("pty.background_tree_kill_failed", {
      pid: detail.pid,
      status: detail.status,
      stderr: detail.stderr,
    });
  }).then((killed) => {
    if (!killed) kill();
  });
}

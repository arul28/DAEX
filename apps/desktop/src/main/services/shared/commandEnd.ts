import type { ChildProcess } from "node:child_process";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";

/** After a kill (a limit, a stop, any signal): the killed processes close their output within moments. */
export const KILLED_OUTPUT_WAIT_MS = 2_000;

/** A shell whose command a signal ended exits with 128 + that signal: HUP, INT, KILL, TERM. */
const SHELL_SIGNAL_EXIT_CODES: ReadonlySet<number | null> = new Set([129, 130, 137, 143]);

export type CommandEnd = {
  /** The command's own exit. Both are null only when `endNow` came before it. */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Something the command started still held its output open. */
  leftRunning: boolean;
};

export type CommandEndWatch = {
  /**
   * The command was stopped (its limit, a teardown), so what outlives the kill
   * is not waited for. Ends the watch at once and answers true when the command
   * itself has already exited; else it ends moments after its exit.
   */
  stopWaiting(): boolean;
  /** Ends the watch at once, even when the command itself has not exited. */
  endNow(): void;
};

/** For a child nobody waits for any more. Outside every closure, so it holds nothing in memory. */
const ignoreLateError = (): void => {};

/**
 * When a command is done: its output closed, or the command itself exited and
 * its output was quiet for `quietMs` (each new print starts the wait again, for
 * `maxMs` in total when given). A process it left running (`npm run dev &`)
 * holds that output open for as long as it lives, so "close" alone never comes.
 *
 * Calls `onEnd` or `onError` once, and never kills. A left process keeps
 * running, and both pipes stay open and read after the end, because a closed
 * one can stop that process at its next print.
 *
 * Every wait for a command's output goes through here: the rule has one home.
 */
export function watchCommandEnd(
  child: Pick<ChildProcess, "on" | "off"> & { stdout: Readable | null; stderr: Readable | null },
  options: {
    quietMs: number;
    maxMs?: number;
    onStdout: (chunk: Buffer) => void;
    onStderr: (chunk: Buffer) => void;
    /** The command could not start. */
    onError: (error: Error) => void;
    onEnd: (end: CommandEnd) => void;
  },
): CommandEndWatch {
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let killed = false;
  let ended = false;
  let quietTimer: NodeJS.Timeout | undefined;
  let maxTimer: NodeJS.Timeout | undefined;
  /**
   * The child and its pipes live as long as a process the command left running,
   * so none of our listeners stays on them: they would keep their owner in memory.
   */
  const release = (): void => {
    ended = true;
    clearTimeout(quietTimer);
    clearTimeout(maxTimer);
    child.off("error", onError).off("exit", onExit).off("close", onClose).on("error", ignoreLateError);
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
    for (const pipe of [child.stdout, child.stderr] as Array<(Readable & Partial<Pick<Socket, "unref">>) | null>) {
      // Still read, and dropped. An open pipe must not keep a one-shot CLI process alive.
      pipe?.resume();
      pipe?.unref?.();
    }
  };
  const finish = (leftRunning: boolean): void => {
    if (ended) return;
    release();
    options.onEnd({ code: exit?.code ?? null, signal: exit?.signal ?? null, leftRunning });
  };
  const waitForOutput = (): void => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => finish(true), killed ? KILLED_OUTPUT_WAIT_MS : options.quietMs);
  };
  const onOutput = (take: (chunk: Buffer) => void) => (chunk: Buffer): void => {
    if (exit && !killed) waitForOutput();
    take(chunk);
  };
  const onStdout = onOutput(options.onStdout);
  const onStderr = onOutput(options.onStderr);
  const onError = (error: Error): void => {
    release();
    options.onError(error);
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exit = { code, signal };
    if (signal || SHELL_SIGNAL_EXIT_CODES.has(code)) killed = true;
    waitForOutput();
    if (options.maxMs !== undefined) maxTimer = setTimeout(() => finish(true), options.maxMs);
  };
  const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    exit ??= { code, signal };
    finish(false);
  };
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  child.on("error", onError).on("exit", onExit).on("close", onClose);

  return {
    stopWaiting(): boolean {
      killed = true;
      if (!exit) return false;
      finish(true);
      return true;
    },
    endNow(): void {
      finish(true);
    },
  };
}

/**
 * Shared pieces of the startup sweeps that reap processes a dead owner left
 * behind (the OpenCode server sweep and the Cursor SDK worker sweep).
 *
 * Each sweep keeps its own listing and its own rule for what counts as an
 * orphan. What they share is how a listing parses and how an orphan dies:
 * SIGTERM then SIGKILL on POSIX, and `taskkill /T /F` on both passes on
 * Windows, which has no signals.
 */

export type ProcessRow = { pid: number; ppid: number; command: string };

/**
 * True while `pid` exists (`kill(pid, 0)` succeeds or throws `EPERM`).
 * Shared across desktop main services and SDK workers without cross-app imports.
 */
export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
  }
}

export const DEFAULT_PARENT_DEATH_POLL_MS = 3_000;

export type ParentDeathWatchdogOptions = {
  /** Pid of the process that owns this child/runtime. */
  parentPid: number;
  /** Poll period. Kept coarse — this trades seconds of orphan life for ~zero cost. */
  intervalMs?: number;
  /** Injectable for tests; defaults to a `process.kill(pid, 0)` probe. */
  isAlive?: (pid: number) => boolean;
  /** Called once, when the parent is first observed gone. */
  onParentGone: () => void;
  onInvalidParent?: (reason: string) => void;
};

/**
 * Rejects pids that must never be probed.
 *
 * `pid <= 0` is the dangerous case: on POSIX `process.kill(0, sig)` signals
 * the caller's entire process group and a negative pid signals that group.
 * Self-pid is rejected because it can never be observed dead.
 */
export function validateParentPid(
  parentPid: number,
  selfPid: number = process.pid,
): { ok: true } | { ok: false; reason: string } {
  if (!Number.isInteger(parentPid)) {
    return { ok: false, reason: `parent pid must be an integer, got ${String(parentPid)}` };
  }
  if (parentPid <= 0) {
    return { ok: false, reason: `parent pid must be positive, got ${parentPid}` };
  }
  if (parentPid === selfPid) {
    return { ok: false, reason: "parent pid is this process — the watchdog could never fire" };
  }
  return { ok: true };
}

/**
 * Periodically checks whether `parentPid` is still alive and calls
 * `onParentGone` once it disappears. Unref'd so it never keeps a worker alive.
 */
export function startParentDeathWatchdog(options: ParentDeathWatchdogOptions): () => void {
  const {
    parentPid,
    intervalMs = DEFAULT_PARENT_DEATH_POLL_MS,
    isAlive = processIsAlive,
    onParentGone,
    onInvalidParent,
  } = options;

  const validation = validateParentPid(parentPid);
  if (!validation.ok) {
    onInvalidParent?.(validation.reason);
    return () => {};
  }

  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    if (isAlive(parentPid)) return;
    stopped = true;
    clearInterval(timer);
    onParentGone();
  }, Math.max(250, Math.floor(intervalMs)));
  timer.unref?.();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}

/**
 * Parses `ps -axo pid=,ppid=,command=` output.
 *
 * Also parses `<pid>\t<ppid>\t<command line>` rows, which is what a Windows
 * CIM query prints when it formats its rows that way. Tabs, because a Windows
 * command line starts with a quoted path that can hold spaces.
 */
export function parseProcessRows(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? "" });
  }
  return rows;
}

const PROCESS_EXIT_POLL_MS = 50;

/** Polls until `pid` is gone. Resolves false when it outlives `timeoutMs`. */
export async function waitForProcessExit(
  pid: number,
  args: {
    timeoutMs: number;
    isAlive: (pid: number) => boolean;
    waitMs: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const attempts = Math.max(1, Math.ceil(args.timeoutMs / PROCESS_EXIT_POLL_MS));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!args.isAlive(pid)) return true;
    await args.waitMs(PROCESS_EXIT_POLL_MS);
  }
  return !args.isAlive(pid);
}

export type OrphanTerminationDeps = {
  platform: NodeJS.Platform;
  /** How long each pass waits for the process to exit. */
  graceMs: number;
  isAlive: (pid: number) => boolean;
  waitMs: (ms: number) => Promise<void>;
  /** POSIX only. */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Windows only: `taskkill /PID <pid> /T /F`. */
  killTree: (pid: number) => boolean | Promise<boolean>;
  /**
   * Runs before each kill. False skips that kill and every later one.
   *
   * A pid freed during a grace can be reused (fast on Windows), and
   * `taskkill /T /F` takes the whole tree of whatever holds the pid now. A
   * sweep that lists once and then kills through several graces uses this to
   * confirm the pid still names the orphan.
   */
  confirm?: (pid: number) => boolean | Promise<boolean>;
};

/**
 * What happened to one orphan: it exited, it survived both passes, or
 * `confirm` said the pid no longer names it, so it was left alone.
 */
export type OrphanTerminationOutcome = "exited" | "survived" | "skipped";

/** Terminates one orphan, escalating once if it survives the grace. */
export async function terminateOrphanProcess(
  pid: number,
  deps: OrphanTerminationDeps,
): Promise<OrphanTerminationOutcome> {
  const passes: Array<NodeJS.Signals | null> = deps.platform === "win32" ? [null, null] : ["SIGTERM", "SIGKILL"];
  for (const signal of passes) {
    if (deps.confirm && !(await deps.confirm(pid))) return "skipped";
    if (signal) deps.kill(pid, signal);
    else await deps.killTree(pid);
    if (await waitForProcessExit(pid, { timeoutMs: deps.graceMs, isAlive: deps.isAlive, waitMs: deps.waitMs })) {
      return "exited";
    }
  }
  return "survived";
}

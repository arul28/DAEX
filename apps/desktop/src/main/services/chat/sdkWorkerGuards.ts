import { processIsAlive, startParentDeathWatchdog } from "../shared/processOrphans";
export const SDK_OWNER_PID_ARG = "--ade-owner-pid=";

/**
 * How long any exit path may take before the worker exits anyway.
 *
 * A timer, because timers still fire when a starved microtask queue keeps
 * every promise from settling.
 */
export const SDK_WORKER_EXIT_DEADLINE_MS = 2_000;

/** How often the worker checks that its owner is still there. */
export const SDK_OWNER_POLL_MS = 2_000;

export function sdkOwnerPidArg(pid: number): string {
  return `${SDK_OWNER_PID_ARG}${pid}`;
}

/** Parses the owner pid from argv tokens or a whole command line. */
export function readSdkOwnerPid(source: readonly string[] | string): number | null {
  const text = typeof source === "string" ? source : source.join(" ");
  // Strict digits, like `readEmbeddedParentPid`: a malformed value must not
  // resolve to some unrelated live pid.
  const match = text.match(new RegExp(`${SDK_OWNER_PID_ARG}(\\d+)(?![\\w.])`));
  if (!match) return null;
  const pid = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}
type TimerLike = { unref?: () => unknown };

/**
 * Builds the single exit path every trigger in the worker goes through.
 *
 * The first call wins. It arms a hard deadline before it starts `dispose`, so
 * a dispose that never settles cannot keep the worker alive.
 */
export function createSdkWorkerExit(args: {
  dispose: () => Promise<void>;
  exit: (code: number) => void;
  deadlineMs?: number;
  setTimer?: (callback: () => void, ms: number) => TimerLike;
}): (code: number) => void {
  const setTimer = args.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  let exiting = false;
  return (code: number) => {
    if (exiting) return;
    exiting = true;
    // Unref: when nothing else holds the loop open, the worker ends on its own
    // and the deadline does not have to wait.
    setTimer(() => args.exit(code), args.deadlineMs ?? SDK_WORKER_EXIT_DEADLINE_MS).unref?.();
    void Promise.resolve()
      .then(args.dispose)
      .catch(() => {})
      .finally(() => args.exit(code));
  };
}

/**
 * Whether the brain that forked this worker is still its owner.
 *
 * A closed IPC channel is decisive: no one can send the worker work again. The
 * pid probe covers a parent that died without closing the channel cleanly. On
 * POSIX an orphan is reparented, so a changed ppid also means the owner is
 * gone, even if its pid was already reused. Windows keeps the original ppid, so
 * the check does not apply there.
 */
export function sdkOwnerStillOwns(args: {
  ownerPid: number;
  proc: { readonly connected?: boolean; readonly ppid: number };
  platform: NodeJS.Platform;
  isAlive: (pid: number) => boolean;
}): boolean {
  if (args.proc.connected === false) return false;
  if (args.platform !== "win32" && args.proc.ppid !== args.ownerPid) return false;
  return args.isAlive(args.ownerPid);
}

/**
 * Installs the shared shutdown path for forked SDK workers (Copilot, Droid,
 * Pi): bounded single-flight exit on `SIGINT`/`SIGTERM`/`disconnect` plus
 * the parent-death watchdog for SIGKILLed owners.
 */
export function installSdkWorkerShutdownGuards(args: {
  dispose: () => Promise<void>;
  deadlineMs?: number;
  onBeforeExit?: () => void;
  exit?: (code: number) => void;
}): { exitWorker: (code: number) => void; stopWatchdog: () => void } {
  const exit = args.exit ?? ((code: number) => process.exit(code));
  const exitWorker = createSdkWorkerExit({
    dispose: async () => {
      args.onBeforeExit?.();
      await args.dispose();
    },
    exit,
    deadlineMs: args.deadlineMs,
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => exitWorker(0));
  }
  process.once("disconnect", () => exitWorker(0));

  const ownerPid = readSdkOwnerPid(process.argv) ?? process.ppid;
  const stopWatchdog = startParentDeathWatchdog({
    parentPid: ownerPid,
    intervalMs: SDK_OWNER_POLL_MS,
    isAlive: (pid) => sdkOwnerStillOwns({
      ownerPid: pid,
      proc: process,
      platform: process.platform,
      isAlive: processIsAlive,
    }),
    onParentGone: () => exitWorker(0),
  });

  return { exitWorker, stopWatchdog };
}

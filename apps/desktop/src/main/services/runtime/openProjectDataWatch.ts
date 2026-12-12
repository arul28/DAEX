import fs from "node:fs";
import path from "node:path";
import type { ProjectDataProblem } from "../../../shared/types/recovery";
import { resolveProjectAdeDir } from "../../../shared/adeDirNames";

/**
 * Fallback polling / membership-sync cadence (ms).
 * Open roots with an active native `fs.watch` do zero `stat` syscalls on this
 * tick; only newly discovered roots or roots where `fs.watch` is unavailable
 * (e.g. deleted `.ade` folder or network mounts) fall back to polling `stat`.
 */
const WATCH_INTERVAL_MS = 5_000;
/** Debounce window for native `fs.watch` bursts on `.ade` / `.daex`. */
const WATCH_EVENT_DEBOUNCE_MS = 150;
/**
 * Safety-poll backstop even when `fs.watch` is attached: catches ancestor
 * directory renames (`mv <projectRoot>`) and unmounted drives where a watcher
 * on `<projectRoot>/.ade` receives no events, while still cutting idle `stat`
 * syscalls 6x on macOS/Linux.
 */
const SAFETY_POLL_INTERVAL_MS = 30_000;

function matchesWatchedEntryName(name: string, adeDirName: string): boolean {
  if (process.platform === "linux") {
    return name === "ade.db" || name === adeDirName;
  }
  const lowered = name.toLowerCase();
  return lowered === "ade.db" || lowered === adeDirName.toLowerCase();
}

type Known = {
  dev: bigint;
  ino: bigint;
  reported: ProjectDataProblem | null;
};

type RootWatch = {
  watcher: fs.FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  checking: boolean;
  recheckQueued: boolean;
  lastCheckedAtMs: number;
};

/**
 * Notices when an open project's `ade.db` disappears or another file takes
 * its place, so the window can show the recovery screen instead of every
 * panel failing. Restoring the same file clears it.
 *
 * Uses native `fs.watch` on each open project's `.ade` / `.daex` directory so
 * idle projects perform zero periodic `stat` syscalls, with automatic fallback
 * to 5 s `stat` polling if `fs.watch` is unavailable (network volumes, missing
 * directory, watcher errors).
 *
 * Only "not found" (ENOENT, or ENOTDIR when a parent became a file) counts
 * as missing; any other error (a volume that is
 * asleep or slow to answer) skips the tick. A project folder that is itself
 * gone, an unplugged drive included, also reads as missing: the recovery
 * screen tells that case apart and offers nothing that would recreate the
 * folder. The stat is asynchronous so a hung mount never blocks the main
 * process.
 */
export function createOpenProjectDataWatch(args: {
  /** Roots of the projects open right now. */
  openRoots: () => Iterable<string>;
  onChange: (projectRoot: string, status: ProjectDataProblem) => void;
}) {
  const known = new Map<string, Known>();
  const watches = new Map<string, RootWatch>();
  let disposed = false;
  let ticking = false;

  const detachWatcherHandle = (state: RootWatch): void => {
    if (!state.watcher) return;
    const handle = state.watcher;
    state.watcher = null;
    try {
      handle.close();
    } catch {
      // Ignore watcher close errors during teardown.
    }
  };

  const closeRootWatch = (root: string): void => {
    const state = watches.get(root);
    if (!state) return;
    watches.delete(root);
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    detachWatcherHandle(state);
  };

  const ensureRootState = (root: string): RootWatch => {
    let state = watches.get(root);
    if (!state) {
      state = { watcher: null, debounceTimer: null, checking: false, recheckQueued: false, lastCheckedAtMs: 0 };
      watches.set(root, state);
    }
    return state;
  };

  const scheduleDebouncedCheck = (root: string): void => {
    if (disposed) return;
    const state = watches.get(root);
    if (!state) return;
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      void checkRoot(root);
    }, WATCH_EVENT_DEBOUNCE_MS);
    state.debounceTimer.unref?.();
  };

  const tryAttachWatcher = (root: string): void => {
    if (disposed) return;
    // On Windows, holding an open `fs.watch` directory handle on `<root>/.ade`
    // can interfere with renaming or deleting the project folder; stay on the
    // lightweight async `stat` tick there.
    if (process.platform === "win32") return;
    const state = ensureRootState(root);
    if (state.watcher) return;
    const adeDir = resolveProjectAdeDir(root);
    const adeDirName = path.basename(adeDir);
    try {
      const watcher = fs.watch(adeDir, { persistent: false }, (_eventType, filename) => {
        if (disposed || state.watcher !== watcher) return;
        const name = typeof filename === "string"
          ? filename
          : filename
            ? String(filename)
            : null;
        // Ignore unrelated files (e.g. ade.db-wal / ade.db-shm / transcripts)
        // so normal database writes never trigger stat churn.
        if (name && !matchesWatchedEntryName(name, adeDirName)) return;
        scheduleDebouncedCheck(root);
      });
      watcher.on("error", () => {
        if (state.watcher === watcher) {
          state.watcher = null;
        }
        try {
          watcher.close();
        } catch {
          // Ignore close failure on errored watcher.
        }
        // The watched directory may have been removed or unmounted: check once
        // and let the fallback timer poll until the directory returns.
        scheduleDebouncedCheck(root);
      });
      state.watcher = watcher;
    } catch {
      // Directory missing, network drive, or watch limit reached: stay in
      // fallback polling mode for this root until attach succeeds.
      state.watcher = null;
    }
  };

  const checkRoot = async (root: string): Promise<void> => {
    if (disposed) return;
    const state = ensureRootState(root);
    if (state.checking) {
      state.recheckQueued = true;
      return;
    }
    state.checking = true;
    try {
      let current: fs.BigIntStats | null;
      try {
        current = await fs.promises.stat(path.join(resolveProjectAdeDir(root), "ade.db"), { bigint: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return;
        current = null;
      }
      if (disposed || !watches.has(root)) return;
      state.lastCheckedAtMs = Date.now();
      const entry = known.get(root);
      if (!entry) {
        // Nothing to compare against until the project has a database.
        if (current) {
          known.set(root, { dev: current.dev, ino: current.ino, reported: null });
          tryAttachWatcher(root);
        } else {
          detachWatcherHandle(state);
        }
        return;
      }
      if (!current) {
        // The watched `.ade` folder may have been deleted or moved; close the
        // potentially stale inode watcher so fallback polling detects recovery.
        detachWatcherHandle(state);
      } else if (!state.watcher) {
        tryAttachWatcher(root);
      }
      const status: ProjectDataProblem | null = !current
        ? "missing"
        : current.dev !== entry.dev || current.ino !== entry.ino ? "replaced" : null;
      if (status === "replaced") {
        // Re-attach cleanly in case `.ade` itself was recreated.
        detachWatcherHandle(state);
        tryAttachWatcher(root);
      }
      if (status === entry.reported) return;
      entry.reported = status;
      if (status) args.onChange(root, status);
    } finally {
      state.checking = false;
      if (!disposed && state.recheckQueued && watches.has(root)) {
        state.recheckQueued = false;
        void checkRoot(root);
      }
    }
  };

  const tick = async (): Promise<void> => {
    if (disposed || ticking) return;
    ticking = true;
    try {
      const roots = new Set(args.openRoots());
      for (const root of [...known.keys()]) {
        if (!roots.has(root)) known.delete(root);
      }
      for (const root of [...watches.keys()]) {
        if (!roots.has(root)) closeRootWatch(root);
      }
      for (const root of roots) {
        const state = watches.get(root);
        // Active native watcher + established baseline: skip periodic stat
        // between 30 s safety-poll backstops (catches ancestor renames / unmounts).
        if (state?.watcher && known.has(root) && Date.now() - state.lastCheckedAtMs < SAFETY_POLL_INTERVAL_MS) continue;
        await checkRoot(root);
      }
    } finally {
      ticking = false;
    }
  };

  const timer = setInterval(() => void tick(), WATCH_INTERVAL_MS);
  timer.unref?.();

  return {
    problem: (projectRoot: string): ProjectDataProblem | null => known.get(projectRoot)?.reported ?? null,
    /** Start over for a project that is closing or opening with new data. */
    forget: (projectRoot: string): void => {
      known.delete(projectRoot);
      closeRootWatch(projectRoot);
    },
    dispose: (): void => {
      disposed = true;
      clearInterval(timer);
      for (const root of [...watches.keys()]) {
        closeRootWatch(root);
      }
      known.clear();
    },
  };
}

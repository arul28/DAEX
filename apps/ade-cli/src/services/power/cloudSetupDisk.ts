/**
 * Lane-launch setup disk-full tracker for a DAEX Cloud computer.
 *
 * Extracted from `cloudDiskGrow.ts`: tracks per-launch setup disk sampling,
 * the temporary 4 MB setup reserve (freed before writing the launch's grow
 * mark so it lands even on a 100%-full disk), `setup-disk-grows.json` history
 * with in-memory rollback, and the regrow guard (`SETUP_MAX_GROWS` / monotonic
 * peak). Delegates the actual disk resize step to `makeRoomForSetup`.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  ChatLaunchEnvironmentDisk,
  ChatLaunchEnvironmentRoom,
} from "../../../../desktop/src/main/services/chat/chatLaunchService";
import type { DiskPressureState } from "../../../../desktop/src/main/services/storage/diskPressure";
import {
  diskFullLine,
  LANE_SETUP_NO_ROOM_TO_SAVE_ERROR,
} from "../../../../desktop/src/shared/types/storage";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * Really short, for a setup that said ENOSPC: under this much free, or under
 * the fraction, or past the guard's own warning. Above it the error came
 * from something else (a quota, a full inode table, a tool's own limit), and
 * a bigger disk wouldn't help.
 */
const SETUP_SHORT_FREE_BYTES = 1024 * 1024 * 1024;
const SETUP_SHORT_FREE_FRACTION = 0.1;
/** Kept on the disk while a setup runs and freed just before the launch writes its grow mark, so a full disk can still take it. */
const SETUP_RESERVE_BYTES = 4 * 1024 * 1024;
/**
 * How often a running setup's free space is read (a local statfs). A failed
 * install often deletes what it wrote, so the disk reads roomy again right
 * after ENOSPC: the run's lowest reading says how short it really ran.
 */
const SETUP_SAMPLE_MS = 2_000;
/** One launch's setup grows at most this often, however much more each run used. */
const SETUP_MAX_GROWS = 4;
/** A launch's grow history goes after this long (no launch's setup waits a day). */
const SETUP_HISTORY_TTL_MS = 24 * 60 * 60_000;

export type SetupDiskSpace = { freeBytes: number; totalBytes: number };

/**
 * One launch's setup grows so far, and its last grown run's peak use (the
 * disk's size less the lowest free space that run read). Peak, not what the
 * run itself added: an installer that leaves its files behind on failure
 * frees them in the next run, which then adds about as much as the last one
 * did while it fills a bigger disk.
 */
type SetupGrowHistory = Record<string, { grows: number; peakBytes: number; at: number }>;

type SetupRun = { startFree: number | null; lowFree: number | null; sampler: ReturnType<typeof setInterval> | null };

/** A short line of command output for the log: token-like runs and home paths cut. */
function safeExcerpt(text: string | null): string | null {
  if (!text) return null;
  return text
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, "…")
    .replace(/\/(?:home|Users|root)\/[^\s/]+/g, "~")
    .slice(0, 160);
}

const formatGb = (bytes: number): string => `${Math.max(0, bytes / 1024 ** 3).toFixed(1)} GB`;

export function createCloudSetupDiskTracker(deps: {
  stateDir: string;
  readDiskSpace: () => SetupDiskSpace | null;
  pressureOf: (space: SetupDiskSpace) => DiskPressureState;
  makeRoomForSetup: (args: {
    stillIdle: () => boolean | Promise<boolean>;
    signal: AbortSignal;
    onAsking?: (detail: string) => void;
  }) => Promise<ChatLaunchEnvironmentRoom | null>;
  logger?: { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };
  now: () => number;
}) {
  const historyFile = path.join(deps.stateDir, "setup-disk-grows.json");
  const reserveDir = path.join(deps.stateDir, "setup-reserve");
  // No setup runs before the brain starts: a reserve left by the last boot goes.
  try { fs.rmSync(reserveDir, { recursive: true, force: true }); } catch { /* nothing to free */ }

  const readHistory = (): SetupGrowHistory => {
    try {
      const parsed = JSON.parse(fs.readFileSync(historyFile, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: SetupGrowHistory = {};
      for (const [launchId, entry] of Object.entries(parsed as Record<string, unknown>)) {
        const e = entry as { grows?: unknown; peakBytes?: unknown; at?: unknown };
        if (typeof e?.grows !== "number" || typeof e.peakBytes !== "number" || typeof e.at !== "number") continue;
        if (deps.now() - e.at > SETUP_HISTORY_TTL_MS) continue;
        out[launchId] = { grows: e.grows, peakBytes: e.peakBytes, at: e.at };
      }
      return out;
    } catch {
      return {};
    }
  };

  const writeHistory = (history: SetupGrowHistory): boolean => {
    const tmp = `${historyFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(historyFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(history), { mode: 0o600 });
      fs.renameSync(tmp, historyFile);
      return true;
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      deps.logger?.warn("cloud.disk_grow_history_write_failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  /**
   * Grows taken back (they never started) whose rollback couldn't be saved yet:
   * the disk that just filled may have no room for the rewrite. Read over the
   * file, and saved with the next history write that succeeds. This boot only,
   * which is enough: a grow that never started brings no restart.
   */
  const rollbacks = new Map<string, SetupGrowHistory[string] | null>();
  const currentHistory = (): SetupGrowHistory => {
    const history = readHistory();
    for (const [launchId, entry] of rollbacks) {
      if (entry) history[launchId] = entry;
      else delete history[launchId];
    }
    return history;
  };
  const saveHistory = (history: SetupGrowHistory): boolean => {
    if (!writeHistory(history)) return false;
    rollbacks.clear();
    return true;
  };

  const setupRuns = new Map<string, SetupRun>();
  const noteLow = (run: SetupRun, freeBytes: number | null | undefined): void => {
    if (freeBytes != null && (run.lowFree == null || freeBytes < run.lowFree)) run.lowFree = freeBytes;
  };
  const stopSampling = (run: SetupRun | undefined): void => {
    if (run?.sampler) clearInterval(run.sampler);
    if (run) run.sampler = null;
  };
  const reservePath = (launchId: string): string => path.join(reserveDir, `${launchId.replace(/[^A-Za-z0-9_-]/g, "_")}.bin`);
  /** The launches whose reserve should be on disk; a write that finishes after its launch let go of it is removed. */
  const reserved = new Set<string>();
  let reserveZeros: Buffer | null = null;
  const freeReserve = (launchId: string): void => {
    reserved.delete(launchId);
    try { fs.rmSync(reservePath(launchId), { force: true }); } catch { /* nothing to free */ }
  };
  /** Written off the event loop (one write on libuv's pool): a setup's start never waits on it. */
  const keepReserve = (launchId: string): void => {
    const target = reservePath(launchId);
    const space = deps.readDiskSpace();
    // Too little room to set any aside: the launch's mark may not land, and then it doesn't grow.
    if (!space || space.freeBytes < SETUP_RESERVE_BYTES * 4) return;
    reserved.add(launchId);
    // Real blocks: a sparse file holds no room.
    reserveZeros ??= Buffer.alloc(SETUP_RESERVE_BYTES);
    void fs.promises.mkdir(reserveDir, { recursive: true })
      .then(() => fs.promises.writeFile(target, reserveZeros!, { mode: 0o600 }))
      .then(() => {
        if (!reserved.has(launchId)) fs.rmSync(target, { force: true });
      })
      .catch((error: unknown) => {
        deps.logger?.warn("cloud.setup_reserve_failed", { error: error instanceof Error ? error.message : String(error) });
        try { fs.rmSync(target, { force: true }); } catch { /* nothing to free */ }
      });
  };

  /** A setup that may grow, once its launch's mark is saved: the history entry `makeRoom` writes first. */
  const pendingGrows = new Map<string, { grows: number; peakBytes: number }>();

  return (stillIdle: () => boolean | Promise<boolean>): ChatLaunchEnvironmentDisk => ({
    setupStarting({ launchId }) {
      stopSampling(setupRuns.get(launchId));
      const startFree = deps.readDiskSpace()?.freeBytes ?? null;
      const run: SetupRun = { startFree, lowFree: startFree, sampler: null };
      run.sampler = setInterval(() => noteLow(run, deps.readDiskSpace()?.freeBytes), SETUP_SAMPLE_MS);
      run.sampler.unref?.();
      setupRuns.set(launchId, run);
      keepReserve(launchId);
    },
    setupEnded({ launchId }) {
      pendingGrows.delete(launchId);
      stopSampling(setupRuns.get(launchId));
      setupRuns.delete(launchId);
      freeReserve(launchId);
    },
    diskFull({ launchId, error }) {
      const space = deps.readDiskSpace();
      const run = setupRuns.get(launchId);
      stopSampling(run);
      const startFree = run?.startFree ?? null;
      const line = safeExcerpt(diskFullLine(error));
      if (!space) return { grow: false, error };
      // The lowest the disk read during the run: a failed install that cleaned up after itself reads roomy now.
      if (run) noteLow(run, space.freeBytes);
      const lowFree = Math.min(run?.lowFree ?? space.freeBytes, space.freeBytes);
      const pressure = deps.pressureOf({ freeBytes: lowFree, totalBytes: space.totalBytes });
      const short = lowFree < SETUP_SHORT_FREE_BYTES
        || lowFree / space.totalBytes < SETUP_SHORT_FREE_FRACTION
        || pressure !== "normal";
      const usedBytes = startFree == null ? null : Math.max(0, startFree - lowFree);
      const peakBytes = space.totalBytes - lowFree;
      if (rollbacks.size) saveHistory(currentHistory());
      const history = currentHistory();
      const before = history[launchId];
      const log = {
        launchId,
        freeMb: Math.round(space.freeBytes / 2 ** 20),
        lowMb: Math.round(lowFree / 2 ** 20),
        totalMb: Math.round(space.totalBytes / 2 ** 20),
        pressure,
        usedMb: usedBytes == null ? null : Math.round(usedBytes / 2 ** 20),
        peakMb: Math.round(peakBytes / 2 ** 20),
        grows: before?.grows ?? 0,
        line,
      };
      if (!short) {
        deps.logger?.info("cloud.setup_disk_full_not_short", log);
        return {
          grow: false,
          error: `Setup said there's no space left on the device, but this computer's disk kept at least ${formatGb(lowFree)} free during setup, so ${BRAND.NAME} didn't grow it (a tool's own limit or a full inode table says the same).${line ? ` Last error: ${line}` : ""} Fix that, then retry.`,
        };
      }
      if (before && (before.grows >= SETUP_MAX_GROWS || peakBytes <= before.peakBytes)) {
        deps.logger?.info("cloud.setup_disk_full_no_regrow", log);
        return {
          grow: false,
          error: `Setup filled this computer's disk again after it grew to ${formatGb(space.totalBytes)}, and another step wouldn't help. Free some space (or use Clear caches in Settings > ${BRAND.CLOUD_NAME}), or make the setup lighter, then retry.`,
        };
      }
      // The reserve goes now, so the launch's mark (and the grow's own notes) have room on a full disk.
      freeReserve(launchId);
      pendingGrows.set(launchId, { grows: (before?.grows ?? 0) + 1, peakBytes });
      deps.logger?.info("cloud.setup_disk_full_grow", log);
      return { grow: true };
    },
    async makeRoom({ launchId, signal, onAsking }) {
      // The launch's mark is saved: only now does this grow count toward the next one's rule.
      const pending = pendingGrows.get(launchId);
      pendingGrows.delete(launchId);
      if (!pending) return null;
      const history = currentHistory();
      const before = history[launchId];
      if (!saveHistory({ ...history, [launchId]: { ...pending, at: deps.now() } })) {
        return { state: "refused", error: LANE_SETUP_NO_ROOM_TO_SAVE_ERROR };
      }
      const room = await deps.makeRoomForSetup({ stillIdle, signal, ...(onAsking ? { onAsking } : {}) });
      // A grow that never started (refused by the plan, busy, cancelled) isn't one:
      // a Retry after the person makes room must grow again, not read "another step wouldn't help".
      if (room?.state !== "growing") {
        rollbacks.set(launchId, before ?? null);
        saveHistory(currentHistory());
      }
      return room;
    },
  });
}

import fs from "node:fs";
import path from "node:path";
import type { LaneEnvInitProgress } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import { writeTextAtomic } from "../shared/utils";

/** Lane ids are uuids; anything else never names a file. */
const SAFE_LANE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const STALE_RUN_MS = 24 * 60 * 60_000;

const INTERRUPTED_STEP_ERROR = "Interrupted: DAEX stopped while this step ran. Run the setup again.";

/** A copy that shares nothing mutable with the live progress, for events and readers. */
export function snapshotLaneEnvInitProgress(progress: LaneEnvInitProgress): LaneEnvInitProgress {
  return {
    ...progress,
    steps: progress.steps.map((step) => ({
      ...step,
      ...(step.commands ? { commands: step.commands.map((command) => ({ ...command })) } : {}),
    })),
  };
}

/** Is a process with this pid still running? A pid we may not signal still runs. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * The last progress of each lane's latest env init, on disk next to the
 * incomplete-init marker, so a restarted brain (or the other host over the
 * same `.ade/`) can still say where a lane's setup got to: the service's
 * progress map is memory-only. One small file per lane, written at status
 * changes, removed when the lane is torn down. Each file names the process
 * that wrote it, so a run still "running" in a file whose writer is gone reads
 * as cut off by a restart.
 */
export function createLaneEnvInitProgressStore({ adeDir, logger }: { adeDir: string; logger: Logger }) {
  const dir = path.join(adeDir, "lane-env-init-progress");
  const fileFor = (laneId: string): string | null => (SAFE_LANE_ID.test(laneId) ? path.join(dir, `${laneId}.json`) : null);

  return {
    write(progress: LaneEnvInitProgress): void {
      const file = fileFor(progress.laneId);
      if (!file) return;
      try {
        // A command's output lines stay in memory: they are not status, and can hold anything a tool prints.
        const stored = { ...progress, steps: progress.steps.map(({ detail: _detail, ...step }) => step) };
        // The shared atomic writer: a reader never sees half a file, and a
        // rename Windows refuses (antivirus, the indexer) falls back safely.
        writeTextAtomic(file, JSON.stringify({ pid: process.pid, progress: stored }));
      } catch (error) {
        logger.warn("lane_env_init.progress_write_failed", {
          laneId: progress.laneId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    forget(laneId: string): void {
      const file = fileFor(laneId);
      if (!file) return;
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        // Inert if it stays: a torn-down lane is never asked about again.
        logger.debug("lane_env_init.progress_forget_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
      }
    },

    /** The persisted progress; a run whose writer is gone reads as failed, its running step as interrupted. */
    read(laneId: string): LaneEnvInitProgress | null {
      const file = fileFor(laneId);
      if (!file || !fs.existsSync(file)) return null;
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown; progress?: LaneEnvInitProgress };
        const progress = parsed?.progress;
        if (!progress || progress.laneId !== laneId || !Array.isArray(progress.steps)) return null;
        const live = progress.overallStatus === "running" || progress.overallStatus === "pending";
        const writer = typeof parsed.pid === "number" ? parsed.pid : -1;
        // A run silent for a day is over whatever the pid says: after a restart
        // an unrelated process can hold the writer's recycled pid.
        const stale = Date.now() - fs.statSync(file).mtimeMs > STALE_RUN_MS;
        if (!live || (!stale && writer !== process.pid && processAlive(writer))) return progress;
        for (const step of progress.steps) {
          if (step.status === "running") {
            step.status = "failed";
            step.error = INTERRUPTED_STEP_ERROR;
            for (const command of step.commands ?? []) {
              if (command.status === "running") command.status = "failed";
            }
          } else if (step.status === "pending") {
            step.status = "skipped";
          }
        }
        progress.overallStatus = "failed";
        if (progress.backgroundStatus === "running" || progress.backgroundStatus === "pending") progress.backgroundStatus = "failed";
        return progress;
      } catch (error) {
        logger.warn("lane_env_init.progress_read_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
        return null;
      }
    },
  };
}

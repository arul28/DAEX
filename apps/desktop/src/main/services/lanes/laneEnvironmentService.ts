import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type {
  LaneEnvInitCommandTiming,
  LaneEnvInitConfig,
  LaneEnvInitProgress,
  LaneEnvInitStep,
  LaneEnvInitStepKind,
  LaneEnvInitEvent,
  LaneEnvFileConfig,
  LaneDependencyInstallConfig,
  LaneMountPointConfig,
  LaneCopyPathConfig,
  LaneDockerConfig,
  LaneOverlayOverrides,
  LaneSetupStepPhase,
  LaneSummary
} from "../../../shared/types";
import { laneSetupScriptIsConfigured } from "../../../shared/types";
import { diskFullLine, LANE_SETUP_DISK_FULL_ERROR, laneSetupDiskFullError, laneSetupOutOfMemoryError } from "../../../shared/types/storage";

/** What a command's output keeps past its 10 MB start: the end, where a tool says why it stopped. */
const OUTPUT_TAIL_CHARS = 64 * 1024;

/** A setup error, or the disk-full sentence with the line that said so. Already that sentence: kept. */
function setupStepError(message: string, code?: unknown): string {
  if (message.startsWith(LANE_SETUP_DISK_FULL_ERROR)) return message;
  const line = diskFullLine(message) ?? (code === "ENOSPC" ? message.split(/\r?\n/)[0]!.trim().slice(0, 200) : null);
  return line ? laneSetupDiskFullError(line) : message;
}

/** How much of a failed command's output a step error keeps. */
const FAILURE_EXCERPT_CHARS = 500;
/** Lines that never say why a command failed: npm's deprecation and notice lines fill its first pages. */
const NOISE_LINE = /^(?:npm |yarn |pnpm )?(?:warn(?:ing)?|notice)\b/i;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;

/**
 * The end of a failed command's output, where a tool says why it stopped,
 * without the warning lines before it; the raw end when that is all there is.
 */
function failureExcerpt(result: { stdout: string; stderr: string; tail: string }): string {
  const output = (result.tail || `${result.stderr}\n${result.stdout}`).replace(ANSI, "");
  const lines = output.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  const said = lines.filter((line) => !NOISE_LINE.test(line.trim()));
  const kept: string[] = [];
  let size = 0;
  for (const line of (said.length > 0 ? said : lines).reverse()) {
    if (kept.length > 0 && size + line.length + 1 > FAILURE_EXCERPT_CHARS) break;
    kept.unshift(line);
    size += line.length + 1;
  }
  const text = kept.join("\n");
  return text.length > FAILURE_EXCERPT_CHARS ? `…${text.slice(-(FAILURE_EXCERPT_CHARS - 1))}` : text;
}

/** A setup command as a step error names it: a long script by its start. */
function commandLabel(label: string): string {
  const flat = label.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
}

/**
 * Why a command failed, from its whole output (start and end): the disk-full
 * sentence when it ran out of disk, else the ENOSPC line that isn't the disk
 * (a file-watcher limit, said after pages of warnings), else the output's end.
 */
function commandFailure(result: { stdout: string; stderr: string; tail: string }): { diskFull: boolean; text: string } {
  const all = `${result.stderr}\n${result.stdout}\n${result.tail}`;
  const line = diskFullLine(all);
  if (line) return { diskFull: true, text: laneSetupDiskFullError(line) };
  const enospc = all.split(/\r?\n/).find((entry) => /\bENOSPC\b/.test(entry))?.trim().slice(0, 300);
  return { diskFull: false, text: enospc || failureExcerpt(result) };
}
import { stripHostRuntimeEnv } from "../shared/hostRuntimeEnv";
import { augmentProcessPathWithShellAndKnownCliDirs, setPathEnvValue } from "../ai/cliExecutableResolver";

import type { Logger } from "../logging/logger";
import {
  isPathEscapeError,
  resolvePathWithinRoot,
  secureCopyPathIntoRoot,
  secureWriteFileWithinRoot,
  signalChildProcessTree,
} from "../shared/utils";
import {
  resolveCliSpawnInvocation,
  resolveWindowsCmdLineInvocation,
  type SpawnInvocation,
} from "../shared/processExecution";
import { mergeLaneEnvInitConfig } from "./laneEnvInitMerge";
import { createLaneEnvironmentProcesses } from "./laneEnvironmentProcesses";
import { watchSetupMemory, type SetupMemoryStop } from "./laneSetupMemoryGuard";
import {
  resolveSetupScriptConfig,
  unsupportedWindowsScriptPathError,
  type ResolvedSetupScript,
  type ResolvedSetupStep,
} from "./setupScriptConfig";

/** Resolve a relative path against `root` and throw if it escapes.  Logs a warning on escape. */
function resolveCheckedPath(
  root: string,
  relative: string,
  logger: Logger,
  logTag: string,
  logContext: Record<string, string>,
  opts: { allowMissing?: boolean } = {},
): string {
  try {
    return resolvePathWithinRoot(root, relative, opts);
  } catch (err) {
    if (isPathEscapeError(err)) {
      logger.warn(logTag, logContext);
      throw new Error("Path escapes allowed directory");
    }
    throw err;
  }
}

/** Whether an error is this file's own rewritten escape message, not `resolvePathWithinRoot`'s. */
function isLaneEscapeRejection(error: unknown): boolean {
  return error instanceof Error && error.message === "Path escapes allowed directory";
}

function secureWriteTextFile(
  root: string,
  relative: string,
  content: string,
  logger: Logger,
  logTag: string,
  logContext: Record<string, string>,
): void {
  try {
    secureWriteFileWithinRoot(root, relative, content, "utf8");
  } catch (error) {
    if (isPathEscapeError(error)) {
      logger.warn(logTag, logContext);
      throw new Error("Path escapes allowed directory");
    }
    throw error;
  }
}

async function secureCopyPath(
  sourceRoot: string,
  sourceRelative: string,
  destRoot: string,
  destRelative: string,
  logger: Logger,
  sourceLogTag: string,
  sourceLogContext: Record<string, string>,
  destLogTag: string,
  destLogContext: Record<string, string>,
): Promise<void> {
  const sourcePath = resolveCheckedPath(sourceRoot, sourceRelative, logger, sourceLogTag, sourceLogContext, { allowMissing: true });
  if (!fs.existsSync(sourcePath)) {
    return;
  }
  try {
    await secureCopyPathIntoRoot(destRoot, destRelative, sourcePath);
  } catch (error) {
    if (isPathEscapeError(error)) {
      logger.warn(destLogTag, destLogContext);
      throw new Error("Path escapes allowed directory");
    }
    throw error;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}

function sanitizeLaneToken(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "lane";
}

function buildDockerProjectName(laneId: string, projectPrefix = "ade"): string {
  return `${projectPrefix}-${sanitizeLaneToken(laneId)}`;
}

/**
 * Free-form setup COMMANDS are user-authored shell lines, not argv — they
 * legitimately use pipes, `&&`, and variable expansion — so they run through
 * the platform shell rather than a bare spawn. Windows goes through the
 * canonical `resolveWindowsCmdLineInvocation` helper (ComSpec + `/d /s /c` +
 * `windowsVerbatimArguments`) so `%VAR%` expands the way the template UI
 * promises.
 */
function resolveShellInvocation(commandLine: string, env: NodeJS.ProcessEnv): SpawnInvocation {
  if (process.platform === "win32") return resolveWindowsCmdLineInvocation(commandLine, env);
  return { command: "/bin/sh", args: ["-c", commandLine], windowsVerbatimArguments: false };
}

/**
 * The env lane setup spawns into: the brain's own env with the user's login
 * shell PATH (and the known CLI dirs) merged in, the same PATH ADE's terminals
 * get (interactive and login shell first, so a version manager set up in
 * `.zshrc` wins over an older Node elsewhere on PATH). A brain started by launchd inherits only `/usr/bin:/bin:…`, so without
 * this a template's `npm ci` failed with "npm: command not found" on any
 * machine whose Node comes from a version manager or a keg-only Homebrew
 * formula, while the same line worked in the lane's terminal. The shell probe
 * is cached and refreshed in the background, so this does not block the brain.
 * The host-only keys go too: `ELECTRON_RUN_AS_NODE` left in an install made any
 * Electron binary a package's install script starts run as plain Node.
 */
function laneSetupProcessEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  setPathEnvValue(env, augmentProcessPathWithShellAndKnownCliDirs({
    env,
    includeInteractiveShell: true,
    preferShellOrder: true,
  }));
  return stripHostRuntimeEnv(env);
}

/**
 * Timeout per install command and per setup command / script. A cold install of
 * a large project (thousands of packages, native builds) can take many minutes,
 * and a lane template is the only place a lane gets its packages, so a short
 * budget would fail a setup that is still working. The abort path still stops
 * a run the user cancels.
 */
export const LANE_ENV_COMMAND_TIMEOUT_MS = 20 * 60_000;
const SETUP_SCRIPT_TIMEOUT_MS = LANE_ENV_COMMAND_TIMEOUT_MS;

export type LaneEnvInitOptions = {
  /**
   * Last-moment "is this init still wanted?" check, evaluated INSIDE the lane
   * queue immediately before any step is planned or run. When it resolves
   * false the init is abandoned: no steps run, no progress is published, and
   * the incomplete-init marker is left exactly as it was.
   *
   * The queue is why the callers' own pre-checks are not enough. The unarchive
   * Docker restore checks the lane is still active and then enqueues, so an
   * archive whose cleanup is already queued ahead of it would run first and the
   * restore would `compose up` a lane that is now archived.
   *
   * Must not call back into this service: it runs inside the queued task, so
   * anything that enqueues for the same lane would deadlock.
   */
  precondition?: () => Promise<boolean>;
  /**
   * `await` (default): the promise settles when every step, background ones
   * included, has run. `detach`: it settles as soon as every blocking step has
   * run (`blockingDoneAt` set, `backgroundStatus: "running"`), while the
   * background steps keep running inside the lane queue, so an archive, delete
   * or abort still stops them. Only a new-lane chat launch detaches; CLI lane
   * create, initEnv, applyTemplate and unarchive keep waiting for everything.
   */
  background?: "await" | "detach";
  /** The lane template the run comes from, carried on its progress for status readers. */
  templateId?: string | null;
  templateName?: string | null;
};

/** How many steps of one parallel group run at once. */
export function laneSetupGroupConcurrency(cpuCount: number = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length): number {
  return Math.min(4, Math.max(2, Math.floor(cpuCount / 2)));
}

/** How often a running step's last output line is published, at most. */
const STEP_DETAIL_INTERVAL_MS = 1_000;
const STEP_DETAIL_MAX_CHARS = 200;

/** Lane ids are uuids; anything else never names a file. */
const SAFE_LANE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const INTERRUPTED_STEP_ERROR = "Interrupted: DAEX stopped while this step ran. Run the setup again.";

/** A copy that shares nothing mutable with the live progress, for events and readers. */
function snapshotProgress(progress: LaneEnvInitProgress): LaneEnvInitProgress {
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

/** The last non-empty output line of a chunk, without colour codes, capped. */
function lastOutputLine(text: string): string | null {
  const lines = text.replace(ANSI, "").split(/\r?\n|\r/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line) return line.length > STEP_DETAIL_MAX_CHARS ? `${line.slice(0, STEP_DETAIL_MAX_CHARS - 1)}…` : line;
  }
  return null;
}

/** A step planned for one init run, with the work it does. */
type PlannedInitStep = {
  id: string;
  kind: LaneEnvInitStepKind;
  label: string;
  phase: LaneSetupStepPhase;
  group?: string;
  run: (progress: LaneEnvInitProgress, step: LaneEnvInitStep) => Promise<string | null>;
};

/** Consecutive entries with the same group form one batch; every other entry is a batch of one. */
export function groupBatches<T extends { group?: string }>(entries: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (const entry of entries) {
    const last = batches[batches.length - 1];
    if (entry.group && last && last[0]!.group === entry.group) last.push(entry);
    else batches.push([entry]);
  }
  return batches;
}

/** Run `work` over `items` with at most `limit` at once; results keep the items' order. */
async function runWithConcurrency<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

type SpawnResult = { exitCode: number; stdout: string; stderr: string; tail: string; stoppedBySignal?: boolean; stoppedForMemory?: SetupMemoryStop };

export function createLaneEnvironmentService({
  projectRoot,
  adeDir,
  logger,
  broadcastEvent: broadcastToRuntime,
}: {
  projectRoot: string;
  adeDir: string;
  logger: Logger;
  broadcastEvent: (ev: LaneEnvInitEvent) => void;
}) {
  const processes = createLaneEnvironmentProcesses({ logger, broadcastToRuntime });
  const broadcastEvent = processes.broadcastEvent;
  // Track in-progress and completed init progress per lane
  const progressMap = new Map<string, LaneEnvInitProgress>();

  /**
   * Lanes whose most recent env init did not finish — cancelled by a teardown
   * or failed on a step.
   *
   * `restoreUnarchivedLaneDocker` re-runs only the Docker step after a plain
   * unarchive, on the premise that env files, dependencies, mounts, copies and
   * the setup script all completed and would only be clobbered by a re-run.
   * That premise is false for a lane archived mid-init, and the evidence is
   * gone by the time anyone could look: cancellation marks the remaining steps
   * `skipped`, and `cleanupLaneEnvironment` ends with `progressMap.delete`.
   *
   * Durable rather than in-memory because the gap it covers is measured in
   * days: a lane can be archived today and unarchived after a restart. The file
   * lives under `.ade/`, which is local runtime state and gitignored, next to
   * the rest of the per-project state. Entries are removed when a later init
   * for that lane completes; a lane deleted while marked leaves one stale id
   * behind, which is inert (nothing ever unarchives it).
   *
   * Read fresh on every access, never cached: the desktop main process and the
   * ade-cli brain both build this service over the same `adeDir`, so a
   * process-lifetime cache would let one host archive a lane mid-init while the
   * other still believed that lane's last init had completed — and hand back a
   * half-built worktree on unarchive. The reads are rare (archive, unarchive and
   * init boundaries) and the file holds a list of lane ids.
   */
  const incompleteInitMarkerPath = path.join(adeDir, "lane-env-init-incomplete.json");

  function loadIncompleteInitLanes(): Set<string> {
    const loaded = new Set<string>();
    try {
      if (fs.existsSync(incompleteInitMarkerPath)) {
        const parsed = JSON.parse(fs.readFileSync(incompleteInitMarkerPath, "utf8"));
        const laneIds = Array.isArray(parsed?.laneIds) ? parsed.laneIds : [];
        for (const laneId of laneIds) {
          if (typeof laneId === "string" && laneId.length > 0) loaded.add(laneId);
        }
      }
    } catch (error) {
      // A corrupt or unreadable marker file must not break init: treat it as
      // "nothing known incomplete" and let the next write replace it.
      logger.warn("lane_env_init.incomplete_marker_read_failed", {
        path: incompleteInitMarkerPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return loaded;
  }

  function persistIncompleteInitLanes(laneIds: Set<string>): void {
    try {
      fs.mkdirSync(path.dirname(incompleteInitMarkerPath), { recursive: true });
      if (laneIds.size === 0) {
        fs.rmSync(incompleteInitMarkerPath, { force: true });
        return;
      }
      fs.writeFileSync(
        incompleteInitMarkerPath,
        JSON.stringify({ laneIds: [...laneIds] }, null, 2),
        "utf8",
      );
    } catch (error) {
      // Best effort: losing the marker degrades unarchive back to docker-only,
      // it must never fail the init or the teardown that triggered it.
      logger.warn("lane_env_init.incomplete_marker_write_failed", {
        path: incompleteInitMarkerPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function markInitIncomplete(laneId: string): void {
    const laneIds = loadIncompleteInitLanes();
    if (laneIds.has(laneId)) return;
    laneIds.add(laneId);
    persistIncompleteInitLanes(laneIds);
  }

  function clearInitIncomplete(laneId: string): void {
    const laneIds = loadIncompleteInitLanes();
    if (!laneIds.delete(laneId)) return;
    persistIncompleteInitLanes(laneIds);
  }

  /**
   * The last progress of each lane's latest run, on disk next to the
   * incomplete-init marker, so a restarted brain (or the other host over the
   * same `.ade/`) can still say where a lane's setup got to: `progressMap` is
   * memory-only. One small file per lane, written at status changes (never at
   * output-line ticks), and removed when the lane is torn down.
   */
  const progressDir = path.join(adeDir, "lane-env-init-progress");

  function progressFilePath(laneId: string): string | null {
    return SAFE_LANE_ID.test(laneId) ? path.join(progressDir, `${laneId}.json`) : null;
  }

  function persistProgress(progress: LaneEnvInitProgress): void {
    const file = progressFilePath(progress.laneId);
    if (!file) return;
    try {
      fs.mkdirSync(progressDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, progress }), "utf8");
      fs.renameSync(tmp, file);
    } catch (error) {
      logger.warn("lane_env_init.progress_write_failed", {
        laneId: progress.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function forgetPersistedProgress(laneId: string): void {
    const file = progressFilePath(laneId);
    if (!file) return;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Inert if it stays: a torn-down lane is never asked about again.
    }
  }

  /**
   * The persisted progress of a run this process is not running. A run the
   * file says is still going, written by a process that is gone, was cut off
   * by a restart: it reads as failed, its running step as interrupted.
   */
  function readPersistedProgress(laneId: string): LaneEnvInitProgress | null {
    const file = progressFilePath(laneId);
    if (!file || !fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown; progress?: LaneEnvInitProgress };
      const progress = parsed?.progress;
      if (!progress || progress.laneId !== laneId || !Array.isArray(progress.steps)) return null;
      const live = progress.overallStatus === "running" || progress.overallStatus === "pending";
      const writer = typeof parsed.pid === "number" ? parsed.pid : -1;
      if (!live || (writer !== process.pid && processAlive(writer))) return progress;
      for (const step of progress.steps) {
        if (step.status === "running") {
          step.status = "failed";
          step.error = INTERRUPTED_STEP_ERROR;
        } else if (step.status === "pending") {
          step.status = "skipped";
        }
      }
      progress.overallStatus = "failed";
      if (progress.backgroundStatus === "running" || progress.backgroundStatus === "pending") progress.backgroundStatus = "failed";
      return progress;
    } catch {
      return null;
    }
  }

  /** Tell every reader, and (by default) write the progress down. */
  function publishProgress(progress: LaneEnvInitProgress, { persist = true }: { persist?: boolean } = {}): void {
    const snapshot = snapshotProgress(progress);
    if (persist) persistProgress(snapshot);
    broadcastEvent({ type: "lane-env-init", progress: snapshot });
  }

  function makeStep(entry: { id: string; kind: LaneEnvInitStepKind; label: string; phase: LaneSetupStepPhase; group?: string }): LaneEnvInitStep {
    return {
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      status: "pending",
      ...(entry.phase === "background" ? { phase: "background" as const } : {}),
      ...(entry.group ? { group: entry.group } : {}),
    };
  }

  function updateStep(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    update: Partial<LaneEnvInitStep>
  ): void {
    Object.assign(step, update);
    publishProgress(progress);
  }

  function markFailed(progress: LaneEnvInitProgress, laneId: string): void {
    progress.overallStatus = "failed";
    progress.completedAt = new Date().toISOString();
    progressMap.set(laneId, progress);
    // Only a run that never reached some of its steps left the worktree
    // half-built. A failure on the LAST step still wrote everything before
    // it — marking that incomplete would make a later unarchive re-template
    // env files and re-copy paths over whatever the user has since edited.
    if (progress.steps.some((step) => step.status === "pending")) markInitIncomplete(laneId);
    publishProgress(progress);
  }

  /**
   * A setup command a signal stopped that ADE did not send (a service stop
   * signals every process at once), so the step's failure is the stop's, not
   * the command's.
   */
  class SetupStoppedBySignalError extends Error {}

  /**
   * Run a single init step with timing and status updates. Returns true on
   * success, false on failure; the caller marks the run failed (once, after
   * every step of a parallel group settled).
   */
  async function runStep(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    action: () => Promise<string | null>
  ): Promise<boolean> {
    const startTime = Date.now();
    updateStep(progress, step, { status: "running", startedAt: new Date(startTime).toISOString() });
    try {
      const errorMessage = await action();
      if (errorMessage) {
        updateStep(progress, step, { status: "failed", error: setupStepError(errorMessage), durationMs: Date.now() - startTime });
        return false;
      }
      updateStep(progress, step, { status: "completed", durationMs: Date.now() - startTime });
      return true;
    } catch (err: any) {
      const message = err?.message ?? String(err);
      updateStep(progress, step, {
        status: "failed",
        error: setupStepError(message, err?.code),
        ...(err instanceof SetupStoppedBySignalError ? { stoppedBySignal: true } : {}),
        durationMs: Date.now() - startTime
      });
      return false;
    } finally {
      if (step.detail) {
        delete step.detail;
        publishProgress(progress, { persist: false });
      }
    }
  }

  /**
   * Run one command of a step with its own timing on the step, and the
   * command's last output line as the step's detail (at most once a second,
   * never written to disk).
   */
  async function timedCommand(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    label: string,
    run: (onLine: (line: string) => void) => Promise<SpawnResult>,
  ): Promise<SpawnResult> {
    const startedAt = Date.now();
    const timing: LaneEnvInitCommandTiming = { label: commandLabel(label), status: "running", startedAt: new Date(startedAt).toISOString() };
    step.commands = [...(step.commands ?? []), timing];
    publishProgress(progress, { persist: false });
    const result = await run((line) => {
      if (step.status !== "running") return;
      step.detail = line;
      publishProgress(progress, { persist: false });
    });
    timing.durationMs = Date.now() - startedAt;
    timing.status = result.exitCode === 0 && !result.stoppedBySignal && !result.stoppedForMemory ? "completed" : "failed";
    logger.info("lane_env_init.command_done", {
      laneId: progress.laneId,
      step: step.id ?? step.kind,
      command: timing.label,
      exitCode: result.exitCode,
      durationMs: timing.durationMs,
    });
    return result;
  }

  /**
   * `guardMemory`: a setup or install command that could take a cloud
   * computer's last memory. Never a teardown (it frees memory) or Docker (its
   * containers run under the daemon, outside the command's process group).
   */
  function runSpawn(
    invocation: SpawnInvocation,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    { guardMemory = false, onLine }: { guardMemory?: boolean; onLine?: (line: string) => void } = {}
  ): Promise<SpawnResult> {
    return new Promise((resolve) => {
      const child = spawn(invocation.command, invocation.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        windowsHide: true,
        // Own process group on POSIX, so a timeout or an abort can kill the
        // whole tree: a shell that forks (`sh -c "npm ci"`, dash on Linux)
        // otherwise leaves the grandchild holding the output pipe open.
        detached: process.platform !== "win32",
      });
      processes.trackChild(child, cwd);
      // On a cloud computer, a command that takes the last memory is stopped before the provider restarts the computer.
      const memoryGuard = !guardMemory ? null : watchSetupMemory(child.pid, {
        onError: (error) => logger.warn("lane_env_init.memory_guard_failed", { error: error instanceof Error ? error.message : String(error) }),
      });
      let stdout = "";
      let stderr = "";
      // Both streams' last 64 KB together, so a reason said past the 10 MB cap is still read.
      let tail = "";
      let settled = false;
      let timedOut = false;
      const maxBuffer = 10 * 1024 * 1024;
      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        signalChildProcessTree(child, "SIGKILL");
      }, timeoutMs);
      const append = (current: string, chunk: Buffer): string =>
        current.length >= maxBuffer
          ? current
          : current + chunk.toString("utf8").slice(0, maxBuffer - current.length);
      const keepTail = (chunk: Buffer) => {
        tail += chunk.toString("utf8");
        if (tail.length > OUTPUT_TAIL_CHARS * 2) tail = tail.slice(-OUTPUT_TAIL_CHARS);
      };
      // The last line said, published at most once a second (leading and trailing).
      let pendingLine: string | null = null;
      let lineEmittedAt = 0;
      let lineTimer: ReturnType<typeof setTimeout> | null = null;
      const flushLine = () => {
        lineTimer = null;
        if (pendingLine == null || !onLine) return;
        lineEmittedAt = Date.now();
        const line = pendingLine;
        pendingLine = null;
        try { onLine(line); } catch { /* a status reader never fails the command */ }
      };
      const noteLine = (chunk: Buffer) => {
        if (!onLine) return;
        const line = lastOutputLine(chunk.toString("utf8"));
        if (!line) return;
        pendingLine = line;
        const wait = STEP_DETAIL_INTERVAL_MS - (Date.now() - lineEmittedAt);
        if (wait <= 0) flushLine();
        else if (!lineTimer) {
          lineTimer = setTimeout(flushLine, wait);
          lineTimer.unref?.();
        }
      };
      const stopLines = () => {
        if (lineTimer) clearTimeout(lineTimer);
        lineTimer = null;
      };
      child.stdout?.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); keepTail(chunk); noteLine(chunk); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); keepTail(chunk); noteLine(chunk); });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopLines();
        memoryGuard?.dispose();
        resolve({ exitCode: 1, stdout, stderr: error instanceof Error ? error.message : String(error), tail: tail.slice(-OUTPUT_TAIL_CHARS) });
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopLines();
        const finish = () => {
          memoryGuard?.dispose();
          const stoppedForMemory = memoryGuard?.stopped() ?? null;
          // Killed by a signal, or a shell that exited 128 + HUP/INT/TERM: and not our timeout's or the memory guard's kill.
          const stoppedBySignal = !timedOut && !stoppedForMemory && (signal != null || code === 129 || code === 130 || code === 143);
          resolve({
            exitCode: code ?? 1,
            stdout,
            stderr,
            tail: tail.slice(-OUTPUT_TAIL_CHARS),
            ...(stoppedBySignal ? { stoppedBySignal } : {}),
            ...(stoppedForMemory ? { stoppedForMemory } : {}),
          });
        };
        // The guard exits right after its kill; a SIGKILL'd command waits for it to know whether it was the guard's.
        if (memoryGuard && (signal === "SIGKILL" || code === 137)) void memoryGuard.settled(2_000).then(finish);
        else finish();
      });
    });
  }

  function execCommand(
    command: string[],
    cwd: string,
    timeoutMs = 120_000,
    options: { guardMemory?: boolean; onLine?: (line: string) => void } = {}
  ): Promise<SpawnResult> {
    const [cmd, ...args] = command;
    if (!cmd) {
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: "Missing command", tail: "" });
    }
    const env = laneSetupProcessEnv();
    return runSpawn(resolveCliSpawnInvocation(cmd, args, env), cwd, env, timeoutMs, options);
  }

  async function copyEnvFiles(
    worktreePath: string,
    envFiles: LaneEnvFileConfig[],
    laneVars: Record<string, string>
  ): Promise<void> {
    for (const file of envFiles) {
      const sourcePath = resolveCheckedPath(projectRoot, file.source, logger, "lane_env_init.env_file_source_escape", { source: file.source, projectRoot }, { allowMissing: true });

      if (!fs.existsSync(sourcePath)) {
        logger.warn("lane_env_init.env_file_missing", { source: file.source });
        continue;
      }

      let content = fs.readFileSync(sourcePath, "utf-8");

      // Apply template variables: merge file-level vars with lane-level vars
      const vars: Record<string, string> = { ...laneVars, ...(file.vars ?? {}) };
      for (const [key, value] of Object.entries(vars)) {
        // Replace {{key}} patterns
        content = content.replace(new RegExp(`\\{\\{${escapeRegExp(key)}\\}\\}`, "g"), value);
      }

      secureWriteTextFile(
        worktreePath,
        file.dest,
        content,
        logger,
        "lane_env_init.env_file_path_escape",
        { dest: file.dest, worktreePath },
      );
      logger.debug("lane_env_init.env_file_copied", { source: file.source, dest: file.dest });
    }
  }

  async function startDocker(
    worktreePath: string,
    docker: LaneDockerConfig,
    laneId: string
  ): Promise<SpawnResult> {
    if (!docker.composePath?.trim()) {
      logger.warn("lane_env_init.docker_compose_missing", { path: docker.composePath ?? "" });
      return { exitCode: 0, stdout: "", stderr: "", tail: "" };
    }
    const composePath = resolveCheckedPath(projectRoot, docker.composePath, logger, "lane_env_init.docker_compose_escape", { path: docker.composePath, projectRoot }, { allowMissing: true });
    if (!fs.existsSync(composePath)) {
      logger.warn("lane_env_init.docker_compose_missing", { path: docker.composePath });
      return { exitCode: 0, stdout: "", stderr: "", tail: "" };
    }

    const projectName = buildDockerProjectName(laneId, docker.projectPrefix);
    const args = [
      "compose",
      "-f", composePath,
      "-p", projectName,
      "up", "-d"
    ];

    if (docker.services?.length) {
      args.push(...docker.services);
    }

    return execCommand(["docker", ...args], worktreePath, 300_000);
  }

  // Any command runs here, like the setup script beside it. Both come only
  // from this machine's `.ade/local.yaml` (a lane template or the project's
  // lane config), never from the repo, so an allowlist guarded nothing and
  // only stopped tools it did not list (uv, pod, mise, make, …).
  async function installDependencies(
    worktreePath: string,
    deps: LaneDependencyInstallConfig[],
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
  ): Promise<{ failures: string[] }> {
    const failures: string[] = [];
    for (const dep of deps) {
      if (!dep.command[0]?.trim()) {
        failures.push("An install step has no command.");
        continue;
      }
      const cwd = resolveCheckedPath(worktreePath, dep.cwd ?? ".", logger, "lane_env_init.dependency_cwd_escape", { cwd: dep.cwd ?? ".", worktreePath });
      const result = await timedCommand(progress, step, dep.command.join(" "), (onLine) =>
        execCommand(dep.command, cwd, LANE_ENV_COMMAND_TIMEOUT_MS, { guardMemory: true, onLine }));
      if (result.stoppedForMemory) {
        logger.warn("lane_env_init.dependency_stopped_for_memory", { command: commandLabel(dep.command.join(" ")), ...result.stoppedForMemory });
        failures.push(laneSetupOutOfMemoryError(result.stoppedForMemory.totalMb));
        continue;
      }
      if (result.stoppedBySignal) throw new SetupStoppedBySignalError(`${dep.command.join(" ")}: stopped by a signal`);
      if (result.exitCode !== 0) {
        const failure = commandFailure(result);
        failures.push(failure.diskFull ? failure.text : `${commandLabel(dep.command.join(" "))}: exited with code ${result.exitCode}${failure.text ? `: ${failure.text}` : ""}`);
        logger.warn("lane_env_init.dependency_install_failed", {
          command: commandLabel(dep.command.join(" ")),
          exitCode: result.exitCode,
          stderr: failure.text
        });
      }
    }
    return { failures };
  }

  async function setupMountPoints(
    worktreePath: string,
    mountPoints: LaneMountPointConfig[]
  ): Promise<void> {
    for (const mp of mountPoints) {
      const sourcePath = resolveCheckedPath(adeDir, mp.source, logger, "lane_env_init.mount_source_path_escape", { source: mp.source, adeDir }, { allowMissing: true });

      if (!fs.existsSync(sourcePath)) {
        logger.warn("lane_env_init.mount_source_missing", { source: mp.source });
        continue;
      }

      // Copy file (not symlink, to avoid cross-worktree issues)
      await secureCopyPath(
        adeDir,
        mp.source,
        worktreePath,
        mp.dest,
        logger,
        "lane_env_init.mount_source_path_escape",
        { source: mp.source, adeDir },
        "lane_env_init.mount_dest_path_escape",
        { dest: mp.dest, worktreePath },
      );
      logger.debug("lane_env_init.mount_point_setup", { source: mp.source, dest: mp.dest });
    }
  }

  async function setupCopyPaths(
    worktreePath: string,
    copyPaths: LaneCopyPathConfig[]
  ): Promise<void> {
    for (const cp of copyPaths) {
      const sourcePath = resolveCheckedPath(projectRoot, cp.source, logger, "lane_env_init.copy_source_path_escape", { source: cp.source, projectRoot }, { allowMissing: true });
      const dest = cp.dest ?? cp.source;

      if (!fs.existsSync(sourcePath)) {
        logger.warn("lane_env_init.copy_path_missing", { source: cp.source });
        continue;
      }

      await secureCopyPath(
        projectRoot,
        cp.source,
        worktreePath,
        dest,
        logger,
        "lane_env_init.copy_source_path_escape",
        { source: cp.source, projectRoot },
        "lane_env_init.copy_dest_path_escape",
        { dest, worktreePath },
      );
      let sourceIsDirectory = false;
      try {
        sourceIsDirectory = fs.statSync(sourcePath).isDirectory();
      } catch {
        sourceIsDirectory = false;
      }
      logger.debug(sourceIsDirectory ? "lane_env_init.copy_path_dir" : "lane_env_init.copy_path_file", { source: cp.source, dest });
    }
  }

  /** The env setup commands run in: the lane's variables, and the primary checkout's path when asked for. */
  function setupScriptEnv(resolved: ResolvedSetupScript, laneVars: Record<string, string>): NodeJS.ProcessEnv {
    const env = laneSetupProcessEnv(laneVars);
    if (resolved.injectPrimaryPath) {
      // The primary lane's root is the project checkout ADE manages lanes from.
      env.PRIMARY_WORKTREE_PATH = projectRoot;
    }
    return env;
  }

  type SetupInvocation = { label: string; invocation: SpawnInvocation };

  /**
   * The configured setup script FILE as an invocation, or the error that stops
   * the step (not runnable on Windows, missing).
   */
  function setupScriptFileInvocation(
    scriptPathConfig: string,
    env: NodeJS.ProcessEnv,
    laneId: string,
  ): SetupInvocation | string {
    const unsupported = unsupportedWindowsScriptPathError(scriptPathConfig);
    if (unsupported) {
      logger.warn("lane_env_init.setup_script_not_runnable_on_windows", { laneId, scriptPath: scriptPathConfig });
      return unsupported;
    }
    const scriptPath = resolveCheckedPath(
      projectRoot,
      scriptPathConfig,
      logger,
      "lane_env_init.setup_script_path_escape",
      { scriptPath: scriptPathConfig, projectRoot },
      { allowMissing: true },
    );
    if (!fs.existsSync(scriptPath)) {
      logger.warn("lane_env_init.setup_script_missing", { laneId, scriptPath: scriptPathConfig });
      return `Setup script not found: ${scriptPathConfig}`;
    }
    // A configured setup SCRIPT FILE is a path, not a command line, so it gets
    // a real `SpawnInvocation` instead of being pasted into a shell string.
    // `resolveCliSpawnInvocation` is the repo's one answer for "spawn this
    // file": `.ps1` goes through an absolutely-resolved PowerShell
    // (`windows-quirks.md` §3/§8) rather than a PATH-relative
    // `powershell.exe` that a file at the lane worktree root could shadow,
    // `.cmd`/`.bat` go through ComSpec, and POSIX keeps invoking the script
    // path directly — which requires the script to be executable and carry a
    // shebang.
    return { label: scriptPath, invocation: resolveCliSpawnInvocation(scriptPath, [], env) };
  }

  /**
   * Run setup commands in order, each timed on the step. Fail-fast like every
   * other step — the first non-zero exit returns an error excerpt. Commands in
   * one step always run one after another (they usually depend on each other);
   * only separate steps of one group run at the same time.
   */
  async function runSetupCommands(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    worktreePath: string,
    commands: SetupInvocation[],
    env: NodeJS.ProcessEnv,
    laneId: string,
    timeoutMs: number,
  ): Promise<string | null> {
    for (const command of commands) {
      const result = await timedCommand(progress, step, command.label, (onLine) =>
        runSpawn(command.invocation, worktreePath, env, timeoutMs, { guardMemory: true, onLine }));
      if (result.stoppedForMemory) {
        logger.warn("lane_env_init.setup_stopped_for_memory", { laneId, command: commandLabel(command.label), ...result.stoppedForMemory });
        return laneSetupOutOfMemoryError(result.stoppedForMemory.totalMb);
      }
      if (result.stoppedBySignal) {
        logger.warn("lane_env_init.setup_script_stopped_by_signal", { laneId, command: command.label, exitCode: result.exitCode });
        throw new SetupStoppedBySignalError(`${command.label}: stopped by a signal`);
      }
      if (result.exitCode !== 0) {
        // npm says why it stopped after pages of warnings: the whole output is read, and the error keeps its end.
        const failure = commandFailure(result);
        if (failure.diskFull) {
          logger.warn("lane_env_init.setup_script_disk_full", { laneId, exitCode: result.exitCode, line: failure.text.slice(LANE_SETUP_DISK_FULL_ERROR.length).trim().slice(0, 160) });
          return failure.text;
        }
        const detail = failure.text;
        logger.warn("lane_env_init.setup_script_failed", {
          laneId,
          command: commandLabel(command.label),
          exitCode: result.exitCode,
          stderr: detail,
        });
        return `${commandLabel(command.label)}: exited with code ${result.exitCode}${detail ? `: ${detail}` : ""}`;
      }
      logger.debug("lane_env_init.setup_script_command_ok", { laneId, command: command.label });
    }
    return null;
  }

  /**
   * The template's flat setup script as one step: each configured command in
   * order, then the script file if one is configured.
   *
   * Takes the already-resolved script: the caller resolved it to decide whether
   * to emit the step at all, and resolving twice invites the two answers to
   * disagree.
   */
  async function runSetupScript(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    worktreePath: string,
    resolved: ResolvedSetupScript,
    laneVars: Record<string, string>,
    laneId: string
  ): Promise<string | null> {
    const env = setupScriptEnv(resolved, laneVars);
    const commands: SetupInvocation[] = resolved.commands.map(
      (line) => ({ label: line, invocation: resolveShellInvocation(line, env) }),
    );
    if (resolved.scriptPath) {
      const file = setupScriptFileInvocation(resolved.scriptPath, env, laneId);
      if (typeof file === "string") return file;
      commands.push(file);
    }
    return runSetupCommands(progress, step, worktreePath, commands, env, laneId, SETUP_SCRIPT_TIMEOUT_MS);
  }

  /** One structured setup step: its commands for this platform, in order. */
  function runStructuredSetupStep(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    worktreePath: string,
    resolved: ResolvedSetupScript,
    declared: ResolvedSetupStep,
    laneVars: Record<string, string>,
    laneId: string,
  ): Promise<string | null> {
    const env = setupScriptEnv(resolved, laneVars);
    const commands = declared.commands.map((line) => ({ label: line, invocation: resolveShellInvocation(line, env) }));
    return runSetupCommands(progress, step, worktreePath, commands, env, laneId, declared.timeoutMs ?? SETUP_SCRIPT_TIMEOUT_MS);
  }

  function buildLaneVars(lane: LaneSummary, overrides: LaneOverlayOverrides): Record<string, string> {
    const slug = lane.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "lane";
    const portStart = overrides.portRange?.start ?? 3000;
    const portEnd = overrides.portRange?.end ?? 3099;
    const hostname = overrides.proxyHostname ?? `${slug}.localhost`;

    return {
      LANE_ID: lane.id,
      LANE_NAME: lane.name,
      LANE_SLUG: slug,
      LANE_BRANCH: lane.branchRef,
      LANE_WORKTREE: lane.worktreePath,
      PORT_RANGE_START: String(portStart),
      PORT_RANGE_END: String(portEnd),
      PORT: String(portStart),
      HOSTNAME: hostname,
      PROXY_HOSTNAME: hostname,
      ...(overrides.env ?? {})
    };
  }

  function normalizeEnvInitConfig(config: LaneEnvInitConfig): LaneEnvInitConfig | undefined {
    const normalized: LaneEnvInitConfig = {
      ...(config.envFiles?.length ? { envFiles: config.envFiles } : {}),
      ...(config.docker ? { docker: config.docker } : {}),
      ...(config.dependencies?.length ? { dependencies: config.dependencies } : {}),
      ...(config.mountPoints?.length ? { mountPoints: config.mountPoints } : {}),
      ...(config.copyPaths?.length ? { copyPaths: config.copyPaths } : {}),
      // Platform-agnostic on purpose: `resolveSetupScriptConfig` answers "is
      // there work for THIS platform", so using it here dropped a
      // windowsCommands-only script out of the normalized config on macOS —
      // and the normalized config is what merges, persists, and ships to other
      // hosts. `laneSetupScriptIsConfigured` is the configured-at-all
      // predicate (it keeps an explicit empty per-OS list).
      ...(laneSetupScriptIsConfigured(config.setupScript) ? { setupScript: config.setupScript } : {})
    };

    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }

  /**
   * One promise tail per lane, so init and cleanup for the SAME lane can never
   * interleave.
   *
   * The unarchive Docker restore is deliberately not awaited by its caller
   * (`docker compose up` has a 300s budget and the mobile unarchive command has
   * 30s), so a quick archive/delete right after an unarchive used to run
   * `compose down` while `compose up` was still bringing the stack up — leaving
   * an archived lane with live containers. Different lanes stay fully parallel.
   */
  const laneQueues = new Map<string, Promise<unknown>>();

  /** Lanes whose init is in its background phase, by worktree path: a teardown kills those commands. */
  const backgroundLanes = new Map<string, string>();

  // Cooperative cancellation flags (cleanupRequested / inFlightInits) live in
  // laneEnvironmentProcesses.ts; see the rationale there.

  // "Torn down", not "archived": the same cancellation fires for delete and
  // archive-and-reclaim, and naming only archive was wrong for two of the three.
  const CANCELLED_FOR_CLEANUP_MESSAGE = "Cancelled: lane is being torn down";

  /**
   * Stop an init whose lane is being torn down: every step that has not run is
   * marked `skipped` with the cancellation reason, and the run ends as `failed`
   * because it did not do what it set out to do.
   */
  function abortInitForCleanup(
    progress: LaneEnvInitProgress,
    laneId: string,
  ): LaneEnvInitProgress {
    for (const step of progress.steps) {
      if (step.status === "pending") {
        step.status = "skipped";
        step.error = CANCELLED_FOR_CLEANUP_MESSAGE;
      }
    }
    progress.overallStatus = "failed";
    progress.completedAt = new Date().toISOString();
    if (progress.backgroundStatus === "running" || progress.backgroundStatus === "pending") progress.backgroundStatus = "failed";
    progressMap.set(laneId, progress);
    // Outlives both this progress entry (the teardown deletes it) and the
    // process, so a later unarchive knows the worktree was left half-built.
    markInitIncomplete(laneId);
    publishProgress(progress);
    logger.warn("lane_env_init.cancelled_for_cleanup", {
      laneId,
      skipped: progress.steps.filter((step) => step.status === "skipped").length,
    });
    return progress;
  }

  function withLaneQueue<T>(laneId: string, task: () => Promise<T>): Promise<T> {
    const previous = laneQueues.get(laneId) ?? Promise.resolve();
    // `then(task, task)` — a failed predecessor must not cancel the follower.
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    laneQueues.set(laneId, tail);
    void tail.then(() => {
      // Only the current tail clears the entry; a later enqueue owns it now.
      if (laneQueues.get(laneId) === tail) laneQueues.delete(laneId);
    });
    return run;
  }

  const service = {
    /**
     * Initialize environment for a newly created lane.
     * Runs env file templating, Docker startup, dependency install, and mount points.
     */
    async initLaneEnvironment(
      lane: LaneSummary,
      config: LaneEnvInitConfig,
      overrides: LaneOverlayOverrides,
      options?: LaneEnvInitOptions,
      onBlockingDone?: (progress: LaneEnvInitProgress) => void,
    ): Promise<LaneEnvInitProgress> {
      // Runs inside the lane queue, so this is the first moment that reflects
      // everything queued ahead of this init — a teardown, most importantly.
      if (options?.precondition && !(await options.precondition())) {
        logger.warn("lane_env_init.skipped_precondition", { laneId: lane.id });
        // Deliberately not recorded and not broadcast: nothing ran, and
        // overwriting the progress entry (or clearing the incomplete-init
        // marker) would erase what the run ahead of this one recorded.
        const now = new Date().toISOString();
        return {
          laneId: lane.id,
          steps: [],
          startedAt: now,
          completedAt: now,
          overallStatus: "completed",
        };
      }

      const laneVars = buildLaneVars(lane, overrides);

      /**
       * The steps to announce and the work each one does, planned together so
       * the two can't disagree about which steps exist — and so the run loop has
       * exactly one boundary at which to honour a queued cleanup.
       *
       * Order is the contract: env files, services, dependencies, mounts and
       * copies first, then the setup steps. Every blocking step runs before
       * any background step.
       */
      const planned: PlannedInitStep[] = [];
      const plan = (entry: Omit<PlannedInitStep, "phase"> & { phase?: LaneSetupStepPhase }) =>
        planned.push({ ...entry, phase: entry.phase ?? "blocking" });

      const envFiles = config.envFiles;
      if (envFiles && envFiles.length > 0) {
        plan({
          id: "env-files",
          kind: "env-files",
          label: `Copy ${envFiles.length} env file(s)`,
          run: async () => {
            await copyEnvFiles(lane.worktreePath, envFiles, laneVars);
            return null;
          },
        });
      }
      const docker = config.docker;
      if (docker) {
        plan({
          id: "docker",
          kind: "docker",
          label: "Start Docker services",
          run: async () => {
            const result = await startDocker(lane.worktreePath, docker, lane.id);
            // A pull that fills the disk says so after pages of progress: the whole output is read for it.
            if (result.exitCode === 0) return null;
            return commandFailure(result).text || `exited with code ${result.exitCode}`;
          },
        });
      }
      const dependencies = config.dependencies;
      if (dependencies && dependencies.length > 0) {
        plan({
          id: "dependencies",
          kind: "dependencies",
          label: `Install dependencies (${dependencies.length} command(s))`,
          run: async (progress, step) => {
            const { failures } = await installDependencies(lane.worktreePath, dependencies, progress, step);
            return failures.length > 0 ? failures.join("; ") : null;
          },
        });
      }
      const mountPoints = config.mountPoints;
      if (mountPoints && mountPoints.length > 0) {
        plan({
          id: "mount-points",
          kind: "mount-points",
          label: `Setup ${mountPoints.length} mount point(s)`,
          run: async () => {
            await setupMountPoints(lane.worktreePath, mountPoints);
            return null;
          },
        });
      }
      const copyPaths = config.copyPaths;
      if (copyPaths && copyPaths.length > 0) {
        plan({
          id: "copy-paths",
          kind: "copy-paths",
          label: `Copy ${copyPaths.length} path(s)`,
          run: async () => {
            await setupCopyPaths(lane.worktreePath, copyPaths);
            return null;
          },
        });
      }
      // Resolved up front so an unconfigured (or platform-empty) setup script
      // never shows up as an empty step.
      const resolvedSetupScript = resolveSetupScriptConfig(config.setupScript);
      if (resolvedSetupScript) {
        if (resolvedSetupScript.macosOnlyOnLinux) {
          // Still run: such templates usually fall back on Linux, just slower. The label says how to fix it.
          logger.warn("lane_env_init.setup_script_macos_on_linux", { laneId: lane.id, tool: resolvedSetupScript.macosOnlyOnLinux });
        }
        const macosNote = resolvedSetupScript.macosOnlyOnLinux ? ", written for macOS: add Linux commands to the template" : "";
        if (resolvedSetupScript.steps) {
          for (const declared of resolvedSetupScript.steps) {
            plan({
              id: declared.id,
              kind: "setup-script",
              label: declared.label,
              phase: declared.phase,
              ...(declared.group ? { group: declared.group } : {}),
              run: (progress, step) => runStructuredSetupStep(progress, step, lane.worktreePath, resolvedSetupScript, declared, laneVars, lane.id),
            });
          }
          const scriptPath = resolvedSetupScript.scriptPath;
          if (scriptPath) {
            plan({
              id: "setup:script",
              kind: "setup-script",
              label: `Run setup script file${macosNote ? ` (${macosNote.slice(2)})` : ""}`,
              run: async (progress, step) => {
                const env = setupScriptEnv(resolvedSetupScript, laneVars);
                const file = setupScriptFileInvocation(scriptPath, env, lane.id);
                if (typeof file === "string") return file;
                return runSetupCommands(progress, step, lane.worktreePath, [file], env, lane.id, SETUP_SCRIPT_TIMEOUT_MS);
              },
            });
          }
        } else {
          const commandCount = resolvedSetupScript.commands.length + (resolvedSetupScript.scriptPath ? 1 : 0);
          plan({
            id: "setup-script",
            kind: "setup-script",
            label: `Run setup script (${commandCount} command(s)${macosNote})`,
            run: (progress, step) => runSetupScript(progress, step, lane.worktreePath, resolvedSetupScript, laneVars, lane.id),
          });
        }
      }

      const templateLabels = {
        ...(options?.templateId ? { templateId: options.templateId } : {}),
        ...(options?.templateName ? { templateName: options.templateName } : {}),
      };

      if (planned.length === 0) {
        const progress: LaneEnvInitProgress = {
          laneId: lane.id,
          steps: [],
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          overallStatus: "completed",
          ...templateLabels,
        };
        progressMap.set(lane.id, progress);
        clearInitIncomplete(lane.id);
        return progress;
      }

      const blocking = planned.filter((entry) => entry.phase !== "background");
      const background = planned.filter((entry) => entry.phase === "background");
      // Shown in run order: every blocking step, then the background ones.
      const ordered = [...blocking, ...background];
      const stepFor = new Map<PlannedInitStep, LaneEnvInitStep>(ordered.map((entry) => [entry, makeStep(entry)]));

      const progress: LaneEnvInitProgress = {
        laneId: lane.id,
        steps: ordered.map((entry) => stepFor.get(entry)!),
        startedAt: new Date().toISOString(),
        overallStatus: "running",
        ...(background.length > 0 ? { backgroundStatus: "pending" as const } : {}),
        ...templateLabels,
      };
      progressMap.set(lane.id, progress);
      publishProgress(progress);

      /**
       * Run steps in order; consecutive steps sharing a group run together, a
       * few at once. A group's steps all run to their end (their failures are
       * all reported), then the run stops at the first failed group.
       */
      const runPhase = async (entries: PlannedInitStep[]): Promise<"ok" | "failed" | "cancelled"> => {
        for (const batch of groupBatches(entries)) {
          // Cooperative cancellation point: a queued archive/delete must not wait
          // out the rest of a multi-minute sequence for a lane that is going away.
          if (processes.isCleanupRequested(lane.id)) {
            abortInitForCleanup(progress, lane.id);
            return "cancelled";
          }
          const results = await runWithConcurrency(batch, batch.length > 1 ? laneSetupGroupConcurrency() : 1, (entry) => {
            const step = stepFor.get(entry)!;
            return runStep(progress, step, () => entry.run(progress, step));
          });
          if (results.every(Boolean)) continue;
          if (processes.isCleanupRequested(lane.id)) {
            // The teardown killed these commands: cancelled, not failed.
            for (const entry of batch) {
              const step = stepFor.get(entry)!;
              if (step.status === "failed" && step.stoppedBySignal) {
                step.status = "skipped";
                step.error = CANCELLED_FOR_CLEANUP_MESSAGE;
                delete step.stoppedBySignal;
              }
            }
            abortInitForCleanup(progress, lane.id);
            return "cancelled";
          }
          return "failed";
        }
        return "ok";
      };

      const blockingOutcome = await runPhase(blocking);
      if (blockingOutcome === "cancelled") return progress;
      if (blockingOutcome === "failed") {
        // The background steps never started: nothing runs behind the lane.
        delete progress.backgroundStatus;
        markFailed(progress, lane.id);
        return progress;
      }

      progress.blockingDoneAt = new Date().toISOString();
      if (background.length > 0) {
        progress.backgroundStatus = "running";
        publishProgress(progress);
        logger.info("lane_env_init.blocking_done", {
          laneId: lane.id,
          blockingSteps: blocking.length,
          backgroundSteps: background.length,
          blockingMs: Date.now() - Date.parse(progress.startedAt),
        });
        // A detached caller goes on now (the agent starts); the rest runs here, in the queue.
        onBlockingDone?.(snapshotProgress(progress));
        backgroundLanes.set(lane.id, lane.worktreePath);
        try {
          const backgroundOutcome = await runPhase(background);
          if (backgroundOutcome === "cancelled") return progress;
          if (backgroundOutcome === "failed") {
            progress.backgroundStatus = "failed";
            markFailed(progress, lane.id);
            logger.warn("lane_env_init.background_failed", {
              laneId: lane.id,
              failed: progress.steps.filter((step) => step.status === "failed").map((step) => step.id ?? step.kind),
            });
            return progress;
          }
          progress.backgroundStatus = "completed";
        } finally {
          backgroundLanes.delete(lane.id);
        }
      }

      progress.overallStatus = "completed";
      progress.completedAt = new Date().toISOString();
      progressMap.set(lane.id, progress);
      // Every planned step ran: whatever was left half-built by an earlier
      // cancelled or failed init has now been redone.
      clearInitIncomplete(lane.id);
      publishProgress(progress);
      logger.info("lane_env_init.completed", {
        laneId: lane.id,
        steps: progress.steps.length,
        backgroundSteps: background.length,
        totalMs: Date.now() - Date.parse(progress.startedAt),
      });
      return progress;
    },

    /** Kill the lane's running setup commands and stop its init; see laneEnvironmentProcesses.ts. */
    abortLaneEnvironment: processes.abortLaneEnvironment,

    /** Observe every env-init progress update for every lane. Returns the unsubscribe. */
    onEvent: processes.onEvent,

    /**
     * Get the current or last env init progress for a lane.
     */
    getProgress(laneId: string): LaneEnvInitProgress | null {
      const live = progressMap.get(laneId);
      // A restart (or the other host over the same `.ade/`) left only the file.
      return live ? snapshotProgress(live) : readPersistedProgress(laneId);
    },

    /**
     * Did this lane's last env init stop before running every planned step?
     *
     * Read by `restoreUnarchivedLaneDocker` to decide between the docker-only
     * restore and a full re-init. Cannot be answered from `getProgress`: the
     * teardown that cancels an init also deletes its progress entry.
     */
    wasLastInitIncomplete(laneId: string): boolean {
      return loadIncompleteInitLanes().has(laneId);
    },

    /**
     * Clean up Docker resources for a lane (called on lane deletion).
     */
    async cleanupLaneEnvironment(
      lane: LaneSummary,
      config: LaneEnvInitConfig | undefined
    ): Promise<void> {
      if (!config?.docker) return;
      if (!config.docker.composePath?.trim()) {
        logger.warn("lane_env_cleanup.docker_compose_missing", { laneId: lane.id, path: config.docker.composePath ?? "" });
        progressMap.delete(lane.id);
        return;
      }
      const projectName = buildDockerProjectName(lane.id, config.docker.projectPrefix);
      let composePath: string;
      let skipExistsCheck = false;
      try {
        composePath = resolveCheckedPath(
          projectRoot,
          config.docker.composePath,
          logger,
          "lane_env_cleanup.docker_compose_escape",
          { laneId: lane.id, path: config.docker.composePath, projectRoot },
          { allowMissing: true },
        );
      } catch (error) {
        if (isLaneEscapeRejection(error)) {
          progressMap.delete(lane.id);
          return;
        }
        logger.warn("lane_env_cleanup.docker_compose_path_validation_failed", {
          laneId: lane.id,
          path: config.docker.composePath,
          error: error instanceof Error ? error.message : String(error),
        });
        composePath = path.isAbsolute(config.docker.composePath)
          ? config.docker.composePath
          : path.resolve(projectRoot, config.docker.composePath);
        skipExistsCheck = true;
      }
      if (!skipExistsCheck && !fs.existsSync(composePath)) {
        logger.warn("lane_env_cleanup.docker_compose_missing", { laneId: lane.id, path: config.docker.composePath });
        progressMap.delete(lane.id);
        return;
      }
      try {
        await execCommand(
          ["docker", "compose", "-f", composePath, "-p", projectName, "down", "--remove-orphans"],
          projectRoot,
          60_000
        );
        logger.info("lane_env_cleanup.docker_down", { laneId: lane.id, projectName });
      } catch (err: any) {
        logger.warn("lane_env_cleanup.docker_down_failed", { laneId: lane.id, error: err?.message });
      }
      progressMap.delete(lane.id);
    },

    /**
     * Resolve the effective env init config for a lane, merging project defaults with overlay overrides.
     */
    resolveEnvInitConfig(
      projectDefault: LaneEnvInitConfig | undefined,
      overlayOverrides: LaneOverlayOverrides
    ): LaneEnvInitConfig | undefined {
      const normalizedDefault = projectDefault ? normalizeEnvInitConfig(projectDefault) : undefined;
      return mergeLaneEnvInitConfig(normalizedDefault, overlayOverrides.envInit);
    },

    dispose(): void {
      progressMap.clear();
      laneQueues.clear();
      backgroundLanes.clear();
      processes.reset();
      // The on-disk marker is deliberately left alone: it outlives the process.
    }
  };

  return {
    ...service,
    initLaneEnvironment: (
      lane: LaneSummary,
      config: LaneEnvInitConfig,
      overrides: LaneOverlayOverrides,
      options?: LaneEnvInitOptions,
    ): Promise<LaneEnvInitProgress> => {
      processes.noteInitStarted(lane.id);
      let releaseEarly: ((progress: LaneEnvInitProgress) => void) | null = null;
      const early = options?.background === "detach"
        ? new Promise<LaneEnvInitProgress>((resolve) => { releaseEarly = resolve; })
        : null;
      const full = withLaneQueue(lane.id, () =>
        service.initLaneEnvironment(lane, config, overrides, options, (progress) => releaseEarly?.(progress)),
      ).finally(() => processes.noteInitSettled(lane.id));
      // Detached: settles at the blocking boundary, or with the whole run when
      // it has no background steps (or stops before reaching them).
      return early ? Promise.race([early, full]) : full;
    },
    cleanupLaneEnvironment: (lane: LaneSummary, config: LaneEnvInitConfig | undefined): Promise<void> => {
      // Raised BEFORE enqueuing so an init already running for this lane sees it
      // at its next step boundary rather than after the whole sequence.
      if (processes.hasInFlightInit(lane.id)) {
        processes.requestCleanup(lane.id);
        logger.warn("lane_env_cleanup.waiting_for_inflight_init", { laneId: lane.id });
      }
      // Background steps run while the lane is in use, often for minutes: a
      // teardown stops them now instead of waiting out an install for a lane
      // that is going away. Blocking steps keep the cooperative stop.
      const backgroundWorktree = backgroundLanes.get(lane.id);
      if (backgroundWorktree) processes.abortLaneEnvironment(lane.id, backgroundWorktree);
      return withLaneQueue(lane.id, async () => {
        // Cleared as cleanup starts: a later init for this lane (unarchive,
        // re-init) must not inherit a cancellation meant for this teardown.
        processes.clearCleanupRequest(lane.id);
        try {
          return await service.cleanupLaneEnvironment(lane, config);
        } finally {
          forgetPersistedProgress(lane.id);
        }
      });
    },
  };
}

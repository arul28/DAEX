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
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { forgetRestoredFiles, recordSetupFiles, restoredFilesAtSetupStart } from "../git/setupFiles";
import {
  canSkipJsInstallForWarmSnapshot,
  cloneWorktreeNodeModulesFromSnapshot,
  computeRepoLockfileFingerprint,
  isPureJsInstallCommand,
  readCloudSnapshotEnv,
  seedWorktreeNodeModulesFromSnapshot,
  wasWorktreeSeededFromSnapshot,
  worktreeNodeModulesPresent,
} from "../projects/cloudPartialClone";

/** A setup that starts this soon after its lane was made is the lane's first. */
const NEW_LANE_SETUP_MS = 10 * 60_000;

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
import { watchCommandEnd, type CommandEnd } from "../shared/commandEnd";
import { stripHostRuntimeEnv } from "../shared/hostRuntimeEnv";
import { augmentProcessPathWithShellAndKnownCliDirsAsync, setPathEnvValue } from "../ai/cliExecutableResolver";

import type { Logger } from "../logging/logger";
import {
  isPathEscapeError,
  resolvePathWithinRoot,
  secureCopyPathIntoRoot,
  secureWriteFileWithinRoot,
  signalChildProcessTree,
} from "../shared/utils";
import {
  quoteWindowsCmdArg,
  resolveCliSpawnInvocation,
  resolveWindowsCmdLineInvocation,
  type SpawnInvocation,
} from "../shared/processExecution";
import { mergeLaneEnvInitConfig } from "./laneEnvInitMerge";
import { createLaneEnvInitProgressStore, snapshotLaneEnvInitProgress } from "./laneEnvInitProgressStore";
import { assignBatchKeys, groupBatches, laneSetupGroupConcurrency, lastOutputLine } from "./laneSetupSteps";
import { runWithConcurrency } from "../../../shared/concurrency";
import { BRAND } from "../../../shared/brand";
import { createLaneEnvironmentProcesses } from "./laneEnvironmentProcesses";
import { watchSetupMemory, type SetupMemoryStop } from "./laneSetupMemoryGuard";
import { normalizeDepRootRelPath } from "./depTreeManifest";
import {
  classifyPureLockfileNodeInstallCommand,
  hasInstallLifecycleScripts,
  installedDepRoot,
  installMayFillOtherFolders,
  mayInstallNodePackages,
  npmInstallMatchesLockfile,
  npmSettingsChangeInstall,
} from "./hotSpareFs";
import { configuredDepRootsFromProjectConfig, type LaneHotSparePool } from "./hotSparePool";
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
    await secureCopyPathIntoRoot(destRoot, destRelative, sourcePath, { sourceRoot });
  } catch (error) {
    if (isPathEscapeError(error)) {
      logger.warn(destLogTag, destLogContext);
      throw new Error("Path escapes allowed directory");
    }
    throw error;
  }
}

/** Older templates copy DAEX's own settings file. It is in DAEX's home now, and a lane has no use for the old one. */
function isDaexSettingsFile(projectRoot: string, source: string): boolean {
  const inProject = path.relative(projectRoot, path.resolve(projectRoot, source.replace(/\\/g, "/")));
  return /^\.(ade|daex)[\\/]local(\.secret)?\.yaml$/i.test(inProject);
}

/**
 * Says on a copy step what it skipped: as its note, and before what its label
 * said. File names come first because the iPhone cuts a label to one line.
 */
function noteSkippedFiles(step: LaneEnvInitStep, missingSources: string[]): void {
  const sources = [...new Set(missingSources)];
  if (sources.length === 0) return;
  const baseNames = sources.map((source) => path.basename(source));
  // Two files with the same name are told apart by their paths.
  const names = sources.map((source) => {
    const baseName = path.basename(source);
    return baseNames.filter((name) => name === baseName).length > 1 ? source : baseName;
  });
  const parts = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  step.note = names.length === 1
    ? `${names[0]} isn't in this project folder, so ${BRAND.NAME} skipped it`
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)} aren't in this project folder, so ${BRAND.NAME} skipped them`;
  step.label = `${step.note}. ${step.label}`;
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

/** A plain command name that is not one of cmd.exe's own commands. */
const NAME_IN_PATH_RE = /^(?!(?:assoc|break|call|cd|chdir|cls|color|copy|date|del|dir|echo|endlocal|erase|exit|for|ftype|goto|if|md|mkdir|mklink|move|path|pause|popd|prompt|pushd|rd|rem|ren|rename|rmdir|set|setlocal|shift|start|time|title|type|ver|verify|vol)$)[\w-]+(\.cmd|\.bat)?$/i;

/**
 * `npm.cmd` looks for npm beside itself. When cmd.exe finds it in PATH by a quoted
 * name, it takes the current folder for its own, and npm doesn't start. So no quotes,
 * except where cmd.exe would then run its own command, such as its `mkdir`.
 */
export function resolveSetupCommandInvocation(cmd: string, args: string[], env: NodeJS.ProcessEnv, platform = process.platform): SpawnInvocation {
  if (platform !== "win32" || !NAME_IN_PATH_RE.test(cmd)) return resolveCliSpawnInvocation(cmd, args, env, platform);
  return resolveWindowsCmdLineInvocation([cmd, ...args.map(quoteWindowsCmdArg)].join(" "), env);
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
async function laneSetupProcessEnv(overrides: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  setPathEnvValue(env, await augmentProcessPathWithShellAndKnownCliDirsAsync({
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
/**
 * Lower OS scheduling priority for a spawned setup or install child so the
 * DAEX brain, `sync_tunnel`, and active agents stay responsive while `npm ci`
 * or native builds run. POSIX inherits `nice=10` (`PRIORITY_BELOW_NORMAL`)
 * across grandchildren; Windows inherits `BELOW_NORMAL_PRIORITY_CLASS`.
 * Best-effort so restricted sandboxes (`EPERM`/`ENOSYS`) or already-exited
 * children never break setup.
 */
export function lowerSetupChildPriority(
  pid: number | undefined,
  setPriority: (pid: number, priority: number) => void = os.setPriority,
): void {
  if (!pid) return;
  try {
    setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Best effort: continue at normal priority rather than failing lane setup.
  }
}

// A Linux setup shell can fork its build before the parent gets a chance to
// call setPriority. nice execs the shell in the same process group, at the
// intended priority from its first instruction. Never resolve it on the lane PATH.
function linuxSetupShellNiceAdjustment(): number | null {
  if (process.platform !== "linux") return null;
  try {
    fs.accessSync("/usr/bin/nice", fs.constants.X_OK);
    return Math.max(0, os.constants.priority.PRIORITY_BELOW_NORMAL - os.getPriority());
  } catch {
    // Fall back to the existing best-effort setPriority on minimal hosts.
    return null;
  }
}

export const LANE_ENV_COMMAND_TIMEOUT_MS = 20 * 60_000;
const SETUP_SCRIPT_TIMEOUT_MS = LANE_ENV_COMMAND_TIMEOUT_MS;

/**
 * A command whose shell has exited is done when its output closes. A process
 * it left running (`npm run dev &`) holds that output open for as long as it
 * lives, so this long without a new line also ends the command.
 */
const LEFT_OUTPUT_QUIET_MS = 60_000;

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
  /** Parts of that template that can't be read. They are left out, and a last step names them. */
  unreadableParts?: string[];
  /**
   * How a snapshot's warm primary `node_modules` reaches this worktree.
   * `move` (default, a Cloud lane's own machine): move it in O(1).
   * `clone` (a managed work copy sharing the primary computer): an isolated
   * copy-on-write clone, never shared or moved, falling back to a normal install.
   */
  snapshotSeed?: "move" | "clone" | "none";
  /** Setup input fingerprint (manifests, lockfiles, toolchain...) the warm seed was verified for. */
  warmDependencyFingerprint?: string;
  /** Called once, at the blocking boundary (only for runs that have background steps). */
  onBlockingDone?: (progress: LaneEnvInitProgress) => void;
};

/** A step planned for one init run, with the work it does. */
type PlannedInitStep = {
  id: string;
  kind: LaneEnvInitStepKind;
  label: string;
  phase: LaneSetupStepPhase;
  group?: string;
  /** Steps with the same key run together (`assignBatchKeys`). */
  batchKey?: string;
  run: (progress: LaneEnvInitProgress, step: LaneEnvInitStep) => Promise<string | null>;
};

/** `exitCode` is the command's own (its shell's). `leftRunning`: something it started still held its output open when it ended. */
type SpawnResult = { exitCode: number; stdout: string; stderr: string; tail: string; leftRunning?: boolean; stoppedBySignal?: boolean; stoppedForMemory?: SetupMemoryStop };

export function createLaneEnvironmentService({
  projectRoot,
  adeDir,
  logger,
  broadcastEvent: broadcastToRuntime,
  hotSparePool,
}: {
  projectRoot: string;
  adeDir: string;
  logger: Logger;
  broadcastEvent: (ev: LaneEnvInitEvent) => void;
  hotSparePool?: LaneHotSparePool | null;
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

  const progressStore = createLaneEnvInitProgressStore({ adeDir, logger });

  /**
   * Tell every reader and write the progress down: at status changes only.
   * Output-line ticks and command timings update the live step without an
   * event; `getProgress` reads them from there.
   */
  function publishProgress(progress: LaneEnvInitProgress): void {
    const snapshot = snapshotLaneEnvInitProgress(progress);
    progressStore.write(snapshot);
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
    // A finished step's last output line is not status: it never rides along.
    if (step.status !== "running") delete step.detail;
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
    if (progress.steps.some((step) => step.status === "pending") && !progress.blockingDoneAt) markInitIncomplete(laneId);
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
      // A part of an old template in a form the step can't use.
      const message = err instanceof TypeError ? "A part of this template can't be read. Open the template in Settings > Lanes and write it again." : err?.message ?? String(err);
      if (err instanceof TypeError) logger.warn("lane_env_init.step_unreadable", { laneId: progress.laneId, kind: step.kind, error: err.message });
      updateStep(progress, step, {
        status: "failed",
        error: setupStepError(message, err?.code),
        ...(err instanceof SetupStoppedBySignalError ? { stoppedBySignal: true } : {}),
        durationMs: Date.now() - startTime
      });
      return false;
    }
  }

  /**
   * Run one command of a step with its own timing on the step, and the
   * command's last output line as the step's detail. Neither is an event of
   * its own; readers see them on the next status change or through
   * `getProgress`.
   */
  async function timedCommand(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    label: string,
    run: (onLine: (line: string) => void) => Promise<SpawnResult>,
  ): Promise<SpawnResult> {
    hotSparePool?.endFreshHandoff(progress.laneId);
    const startedAt = Date.now();
    const timing: LaneEnvInitCommandTiming = { label: commandLabel(label), status: "running", startedAt: new Date(startedAt).toISOString() };
    step.commands = [...(step.commands ?? []), timing];
    const result = await run((line) => {
      if (step.status === "running") step.detail = line;
    });
    timing.durationMs = Date.now() - startedAt;
    const stopped = result.stoppedBySignal || result.stoppedForMemory || processes.isCleanupRequested(progress.laneId);
    timing.status = result.exitCode === 0 && !stopped ? "completed" : "failed";
    logger.info("lane_env_init.command_done", {
      laneId: progress.laneId,
      step: step.id ?? step.kind,
      command: timing.label,
      exitCode: result.exitCode,
      durationMs: timing.durationMs,
      ...(result.leftRunning ? { leftRunning: true } : {}),
    });
    return result;
  }

  /**
   * Runs one command to its end (`watchCommandEnd`): its output closed, or,
   * once the command itself (its shell) has exited, a quiet minute or
   * `timeoutMs` in total. A process it leaves running keeps running.
   *
   * `guardMemory`: a setup or install command that could take a cloud
   * computer's last memory. Never a teardown (it frees memory) or Docker (its
   * containers run under the daemon, outside the command's process group).
   * `lowPriority`: lower OS scheduling priority (`PRIORITY_BELOW_NORMAL`) so
   * heavy installs/builds never starve the DAEX brain, `sync_tunnel`, or an
   * active agent (including when `Start now` or `phase: "background"` runs).
   */
  function runSpawn(
    invocation: SpawnInvocation,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    { guardMemory = false, lowPriority = false, onLine }: { guardMemory?: boolean; lowPriority?: boolean; onLine?: (line: string) => void } = {}
  ): Promise<SpawnResult> {
    return new Promise((resolve) => {
      const adjustment = lowPriority && invocation.command === "/bin/sh" ? linuxSetupShellNiceAdjustment() : null;
      const command = adjustment === null ? invocation.command : "/usr/bin/nice";
      const args = adjustment === null ? invocation.args : ["-n", String(adjustment), invocation.command, ...invocation.args];
      const child = spawn(command, args, {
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
      if (lowPriority && adjustment === null) lowerSetupChildPriority(child.pid);
      // On a cloud computer, a command that takes the last memory is stopped before the provider restarts the computer.
      const memoryGuard = !guardMemory ? null : watchSetupMemory(child.pid, {
        onError: (error) => logger.warn("lane_env_init.memory_guard_failed", { error: error instanceof Error ? error.message : String(error) }),
      });
      let stdout = "";
      let stderr = "";
      // Both streams' last 64 KB together, so a reason said past the 10 MB cap is still read.
      let tail = "";
      let timedOut = false;
      const maxBuffer = 10 * 1024 * 1024;
      const settle = (result: SpawnResult) => {
        memoryGuard?.dispose();
        resolve(result);
      };
      /** Nothing is waited for or recorded after it. */
      const stopTracking = () => {
        clearTimeout(limitTimer);
        processes.untrackChild(child);
      };
      const onEnd = ({ code, signal, leftRunning }: CommandEnd) => {
        stopTracking();
        const end = () => {
          const stoppedForMemory = memoryGuard?.stopped() ?? null;
          // Killed by a signal, or a shell that exited 128 + HUP/INT/TERM: and not our timeout's or the memory guard's kill.
          const stoppedBySignal = !timedOut && !stoppedForMemory && (signal != null || code === 129 || code === 130 || code === 143);
          settle({
            exitCode: code ?? 1,
            stdout,
            stderr,
            tail: tail.slice(-OUTPUT_TAIL_CHARS),
            ...(leftRunning ? { leftRunning } : {}),
            ...(stoppedBySignal ? { stoppedBySignal } : {}),
            ...(stoppedForMemory ? { stoppedForMemory } : {}),
          });
        };
        // The guard exits right after its kill; a SIGKILL'd command waits for it to know whether it was the guard's.
        if (memoryGuard && (signal === "SIGKILL" || code === 137)) void memoryGuard.settled(2_000).then(end);
        else end();
      };
      const append = (current: string, chunk: Buffer): string =>
        current.length >= maxBuffer
          ? current
          : current + chunk.toString("utf8").slice(0, maxBuffer - current.length);
      const noteOutput = (chunk: Buffer) => {
        tail += chunk.toString("utf8");
        if (tail.length > OUTPUT_TAIL_CHARS * 2) tail = tail.slice(-OUTPUT_TAIL_CHARS);
        // The last line said, for a status reader (a field write, no event).
        const line = onLine ? lastOutputLine(chunk.toString("utf8")) : null;
        if (line) onLine?.(line);
      };
      const watch = watchCommandEnd(child, {
        quietMs: LEFT_OUTPUT_QUIET_MS,
        onStdout: (chunk) => {
          stdout = append(stdout, chunk);
          noteOutput(chunk);
        },
        onStderr: (chunk) => {
          stderr = append(stderr, chunk);
          noteOutput(chunk);
        },
        onError: (error) => {
          stopTracking();
          settle({ exitCode: 1, stdout, stderr: error instanceof Error ? error.message : String(error), tail: tail.slice(-OUTPUT_TAIL_CHARS) });
        },
        onEnd,
      });
      const limitTimer = setTimeout(() => {
        if (watch.stopWaiting()) return;
        timedOut = true;
        signalChildProcessTree(child, "SIGKILL");
      }, timeoutMs);
      processes.trackChild(child, cwd, () => void watch.stopWaiting());
    });
  }

  async function execCommand(
    command: string[],
    cwd: string,
    timeoutMs = 120_000,
    options: { guardMemory?: boolean; lowPriority?: boolean; onLine?: (line: string) => void; laneId?: string } = {}
  ): Promise<SpawnResult> {
    const [cmd, ...args] = command;
    if (!cmd) {
      return { exitCode: 1, stdout: "", stderr: "Missing command", tail: "" };
    }
    const env = await laneSetupProcessEnv();
    if (options.laneId && processes.isCleanupRequested(options.laneId)) {
      return { exitCode: 1, stdout: "", stderr: CANCELLED_FOR_CLEANUP_MESSAGE, tail: CANCELLED_FOR_CLEANUP_MESSAGE };
    }
    return runSpawn(resolveSetupCommandInvocation(cmd, args, env), cwd, env, timeoutMs, options);
  }

  /** Returns the sources the project folder doesn't have: skipped, never a reason to stop the setup. */
  async function copyEnvFiles(
    worktreePath: string,
    envFiles: LaneEnvFileConfig[],
    laneVars: Record<string, string>
  ): Promise<string[]> {
    const missing: string[] = [];
    for (const file of envFiles) {
      if (isDaexSettingsFile(projectRoot, file.source)) continue;
      const sourcePath = resolveCheckedPath(projectRoot, file.source, logger, "lane_env_init.env_file_source_escape", { source: file.source, projectRoot }, { allowMissing: true });

      if (!fs.existsSync(sourcePath)) {
        logger.warn("lane_env_init.env_file_missing", { source: file.source });
        missing.push(file.source);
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
    return missing;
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

    hotSparePool?.endFreshHandoff(laneId);
    return execCommand(["docker", ...args], worktreePath, 300_000, { laneId });
  }

  function seedSnapshotWorktree(worktreePath: string): boolean {
    if (!isAdeCloudComputer() || !readCloudSnapshotEnv()) return false;
    return seedWorktreeNodeModulesFromSnapshot(projectRoot, worktreePath, logger);
  }

  /**
   * Seed warm node_modules for one run. A normal Cloud lane keeps moving the
   * snapshot's primary node_modules into its worktree; a managed work copy
   * gets an isolated CoW clone and falls back to a normal install when the
   * disk can't clone or the lockfile/input fingerprint doesn't match.
   */
  async function seedSnapshotWorktreeForRun(
    worktreePath: string,
    mode: LaneEnvInitOptions["snapshotSeed"],
    fingerprint: string | undefined,
  ): Promise<boolean> {
    if (mode === "none") return false;
    if (!isAdeCloudComputer() || !readCloudSnapshotEnv()) return false;
    if ((mode ?? "move") === "clone") {
      const result = await cloneWorktreeNodeModulesFromSnapshot(projectRoot, worktreePath, {
        logger,
        ...(fingerprint ? { fingerprint } : {}),
      });
      return result === "seeded";
    }
    return seedWorktreeNodeModulesFromSnapshot(projectRoot, worktreePath, logger, fingerprint ? { fingerprint } : {});
  }

  // Any command runs here, like the setup script beside it. Both come only
  // from this machine's `local.yaml` (a lane template or the project's
  // lane config), never from the repo, so an allowlist guarded nothing and
  // only stopped tools it did not list (uv, pod, mise, make, …).
  async function installDependencies(
    worktreePath: string,
    deps: LaneDependencyInstallConfig[],
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    laneId: string,
    seedMode: LaneEnvInitOptions["snapshotSeed"],
    warmFingerprint: string | undefined,
  ): Promise<{ failures: string[] }> {
    const failures: string[] = [];
    await seedSnapshotWorktreeForRun(worktreePath, seedMode, warmFingerprint);
    const snapshotLockHash = readCloudSnapshotEnv()?.lockfileFingerprint ?? null;
    /**
     * A pure root JS install may be skipped only when the snapshot seed is for
     * this run's input fingerprint, the lockfile still matches the snapshot,
     * `node_modules` really exists and is not empty, and (for npm) npm's own
     * record shows the tree is still what the lockfile asks for.
     */
    const canReuseWarmInstall = (depCwd: string, depCommand: string[], installClass: ReturnType<typeof classifyPureLockfileNodeInstallCommand>): boolean => {
      if (!isAdeCloudComputer() || !snapshotLockHash || seedMode === "none") return false;
      if (seedMode === "clone" && !warmFingerprint) return false;
      const rootCwd = depCwd === "" || depCwd === "." || depCwd === "./";
      if (!rootCwd || !isPureJsInstallCommand(depCommand)) return false;
      if (!wasWorktreeSeededFromSnapshot(worktreePath, warmFingerprint)) return false;
      if (!canSkipJsInstallForWarmSnapshot(worktreePath)) return false;
      if (computeRepoLockfileFingerprint(worktreePath) !== snapshotLockHash) return false;
      if (!worktreeNodeModulesPresent(worktreePath)) return false;
      if (installClass.manager === "npm" && !npmInstallMatchesLockfile(worktreePath, { ignoreScripts: installClass.ignoreScripts })) return false;
      return true;
    };
    for (const dep of deps) {
      if (processes.isCleanupRequested(laneId)) {
        failures.push(CANCELLED_FOR_CLEANUP_MESSAGE);
        break;
      }
      // An old template can hold any form here.
      if (!Array.isArray(dep.command) || !dep.command.every((part) => typeof part === "string") || (dep.cwd != null && typeof dep.cwd !== "string")) {
        failures.push("An install step can't be read. Open the template in Settings > Lanes and write its install command again.");
        continue;
      }
      if (!dep.command[0]?.trim()) {
        failures.push("An install step has no command.");
        continue;
      }
      const depCwd = (dep.cwd ?? ".").trim();
      const cwd = resolveCheckedPath(worktreePath, dep.cwd ?? ".", logger, "lane_env_init.dependency_cwd_escape", { cwd: dep.cwd ?? ".", worktreePath });
      const installClass = classifyPureLockfileNodeInstallCommand(dep.command);
      if (canReuseWarmInstall(depCwd, dep.command, installClass)) {
        logger.info("lane_env_init.dependency_skipped_warm_snapshot", {
          command: commandLabel(dep.command.join(" ")),
          worktreePath,
        });
        continue;
      }
      if (hotSparePool && mayInstallNodePackages(dep.command)) {
        const nodeModulesRel = installedDepRoot(dep.cwd);
        const npmInstall = { ignoreScripts: installClass.ignoreScripts };
        if (
          nodeModulesRel &&
          installClass.isPure &&
          // Only npm leaves a record that shows what it installed.
          installClass.manager === "npm" &&
          (npmInstall.ignoreScripts || !hasInstallLifecycleScripts(cwd)) &&
          !npmSettingsChangeInstall(cwd, worktreePath, await laneSetupProcessEnv()) &&
          npmInstallMatchesLockfile(cwd, npmInstall) &&
          (await hotSparePool.canReuseClaimedDepRoot(laneId, worktreePath, nodeModulesRel, { npmInstall }))
        ) {
          logger.info("lane_env_init.dependency_reused_from_spare", {
            laneId,
            command: commandLabel(dep.command.join(" ")),
            depRoot: nodeModulesRel,
          });
          continue;
        }
        // Whatever its flags: an install never starts on a copy it can't be skipped for.
        const onlyHere = nodeModulesRel && !installMayFillOtherFolders(dep.command, cwd, worktreePath) ? nodeModulesRel : undefined;
        try {
          await hotSparePool.dropUnusedInstallCopies(laneId, worktreePath, onlyHere);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          logger.warn("lane_env_init.dependency_not_started", { laneId, command: commandLabel(dep.command.join(" ")), error: reason });
          failures.push(`${commandLabel(dep.command.join(" "))}: not started. ${reason}`);
          // Nor is any command after it: it would run with those packages.
          break;
        }
      }
      const result = await timedCommand(progress, step, dep.command.join(" "), (onLine) =>
        execCommand(dep.command, cwd, LANE_ENV_COMMAND_TIMEOUT_MS, { guardMemory: true, lowPriority: true, onLine, laneId }));
      if (processes.isCleanupRequested(laneId)) {
        failures.push(CANCELLED_FOR_CLEANUP_MESSAGE);
        break;
      }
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
      if (isDaexSettingsFile(path.dirname(adeDir), path.join(adeDir, mp.source))) continue;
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

  /** Returns the sources the project folder doesn't have, like `copyEnvFiles`. */
  async function setupCopyPaths(
    worktreePath: string,
    copyPaths: LaneCopyPathConfig[],
    laneId: string,
  ): Promise<string[]> {
    const missing: string[] = [];
    const copiedDepRoots: string[] = [];
    for (const cp of copyPaths) {
      if (isDaexSettingsFile(projectRoot, cp.source)) continue;
      const sourcePath = resolveCheckedPath(projectRoot, cp.source, logger, "lane_env_init.copy_source_path_escape", { source: cp.source, projectRoot }, { allowMissing: true });
      const dest = cp.dest ?? cp.source;

      // The spare holds a folder from the same place in the project folder.
      const fromSamePlace = normalizeDepRootRelPath(cp.source) === normalizeDepRootRelPath(dest);
      if (hotSparePool && fromSamePlace && (await hotSparePool.canReuseClaimedDepRoot(laneId, worktreePath, dest, "copy-paths"))) {
        logger.info("lane_env_init.copy_path_reused_from_spare", { laneId, source: cp.source, dest });
        continue;
      }
      // Nor is a copy put on top of one that it can't be skipped for.
      const depRoot = normalizeDepRootRelPath(dest);
      if (hotSparePool && depRoot) await hotSparePool.dropUnusedInstallCopies(laneId, worktreePath, depRoot);

      if (!fs.existsSync(sourcePath)) {
        logger.warn("lane_env_init.copy_path_missing", { source: cp.source });
        missing.push(cp.source);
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
      if (sourceIsDirectory && path.posix.basename(dest.replace(/\\/g, "/")) === "node_modules") {
        copiedDepRoots.push(dest);
      }
      logger.debug(sourceIsDirectory ? "lane_env_init.copy_path_dir" : "lane_env_init.copy_path_file", { source: cp.source, dest });
    }
    if (hotSparePool && copiedDepRoots.length > 0) {
      void hotSparePool.recordLaneDepManifest(laneId, worktreePath, copiedDepRoots).catch((error) => {
        logger.warn("lane.hot_spare.record_dep_manifest_failed", {
          laneId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return missing;
  }

  /** The env setup commands run in: the lane's variables, and the primary checkout's path when asked for. */
  async function setupScriptEnv(resolved: ResolvedSetupScript, laneVars: Record<string, string>): Promise<NodeJS.ProcessEnv> {
    const env = await laneSetupProcessEnv(laneVars);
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
      if (processes.isCleanupRequested(laneId)) return CANCELLED_FOR_CLEANUP_MESSAGE;
      const result = await timedCommand(progress, step, command.label, (onLine) =>
        runSpawn(command.invocation, worktreePath, env, timeoutMs, { guardMemory: true, lowPriority: true, onLine }));
      // Also after exit code 0: a teardown ends the wait for what the shell left running.
      if (processes.isCleanupRequested(laneId)) return CANCELLED_FOR_CLEANUP_MESSAGE;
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
   * One setup step: its commands in order, then the script file when the step
   * runs it (the flat lists' step, or the last step after declared steps).
   *
   * Takes the already-resolved step: the caller resolved the script to decide
   * which steps to emit at all, and resolving twice invites the two answers to
   * disagree.
   */
  async function runSetupStep(
    progress: LaneEnvInitProgress,
    step: LaneEnvInitStep,
    worktreePath: string,
    resolved: ResolvedSetupScript,
    declared: ResolvedSetupStep,
    laneVars: Record<string, string>,
    laneId: string,
  ): Promise<string | null> {
    const env = await setupScriptEnv(resolved, laneVars);
    if (processes.isCleanupRequested(laneId)) return CANCELLED_FOR_CLEANUP_MESSAGE;
    const commands: SetupInvocation[] = declared.commands.map(
      (line) => ({ label: line, invocation: resolveShellInvocation(line, env) }),
    );
    if (declared.runsScriptFile && resolved.scriptPath) {
      const file = setupScriptFileInvocation(resolved.scriptPath, env, laneId);
      if (typeof file === "string") return file;
      commands.push(file);
    }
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
    // Not past the blocking boundary: the agent and the person have worked in
    // the lane since, and a full re-init on unarchive would re-template env
    // files and re-copy paths over their edits. Only background steps were
    // cut short; their status says so.
    if (!progress.blockingDoneAt) markInitIncomplete(laneId);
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
      const seedMode = options?.snapshotSeed ?? "move";
      const warmFingerprint = options?.warmDependencyFingerprint;
      // On a snapshot-born cloud computer, seed warm primary node_modules into the worktree before any setup step runs.
      await seedSnapshotWorktreeForRun(lane.worktreePath, seedMode, warmFingerprint);
      let copiesStuck: string | null = null;
      try {
        await hotSparePool?.keepOnlyAskedInstallCopies(lane.id, lane.worktreePath, configuredDepRootsFromProjectConfig({ laneEnvInit: config }));
      } catch (error) {
        copiesStuck = error instanceof Error ? error.message : String(error);
      }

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

      if (copiesStuck) {
        // First, and it fails: no other step may start on top of those packages.
        const reason = copiesStuck;
        plan({ id: "spare-packages", kind: "dependencies", label: "Clear unused packages", run: async () => reason });
      }

      const unreadable = [...(options?.unreadableParts ?? [])];
      // An entry that can't be copied broke the setup only where its source exists: there it is left out and named.
      // An environment file is never a folder. A mount with an empty destination is one: it fills the lane's own folder.
      const copyable = <T extends { source: string; dest: string }>(field: string, root: string, files: T[] | undefined): T[] | undefined => {
        const kept = files?.filter(({ source, dest }) => {
          // A source outside the root, or on another host, is never looked at: the copy step refuses it.
          let from: string;
          try {
            from = resolvePathWithinRoot(root, source, { allowMissing: true });
          } catch {
            return true;
          }
          if (isDaexSettingsFile(projectRoot, path.resolve(root, source)) || !fs.existsSync(from)) return true;
          const isFolder = fs.statSync(from).isDirectory();
          return field === "envFiles" ? Boolean(dest) && !isFolder : Boolean(dest) || (dest === "" && isFolder);
        });
        if (kept && kept.length < files!.length) unreadable.push(field);
        return kept;
      };

      const envFiles = copyable("envFiles", projectRoot, config.envFiles);
      if (envFiles && envFiles.length > 0) {
        plan({
          id: "env-files",
          kind: "env-files",
          label: `Copy ${envFiles.length} env file(s)`,
          run: async (_progress, step) => {
            noteSkippedFiles(step, await copyEnvFiles(lane.worktreePath, envFiles, laneVars));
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
            if (processes.isCleanupRequested(lane.id)) return CANCELLED_FOR_CLEANUP_MESSAGE;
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
            const { failures } = await installDependencies(lane.worktreePath, dependencies, progress, step, lane.id, seedMode, warmFingerprint);
            return failures.length > 0 ? failures.join("; ") : null;
          },
        });
      }
      const mountPoints = copyable("mountPoints", adeDir, config.mountPoints);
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
          run: async (_progress, step) => {
            noteSkippedFiles(step, await setupCopyPaths(lane.worktreePath, copyPaths, lane.id));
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
        for (const declared of resolvedSetupScript.steps) {
          plan({
            id: declared.id,
            kind: "setup-script",
            label: declared.label,
            phase: declared.phase,
            ...(declared.group ? { group: declared.group } : {}),
            run: (progress, step) => runSetupStep(progress, step, lane.worktreePath, resolvedSetupScript, declared, laneVars, lane.id),
          });
        }
      }

      unreadable.push(...(resolvedSetupScript?.unreadable ?? []));
      if (unreadable.length) {
        // Last, also behind background steps: a failed step ends the run, and what can be read must run.
        plan({
          id: "template-unreadable",
          kind: "setup-script",
          label: "Check the lane's setup",
          phase: planned.some((entry) => entry.phase === "background") ? "background" : "blocking",
          run: async () => `This lane's setup has parts that can't be read, so they were left out: ${[...new Set(unreadable)].join(", ")}. Write them again in ${options?.templateId ? "the template (Settings > Lanes) or " : ""}the project's settings.`,
        });
      }

      const templateLabels = {
        ...(options?.templateId ? { templateId: options.templateId } : {}),
        ...(options?.templateName ? { templateName: options.templateName } : {}),
      };

      if (planned.length === 0) {
        forgetRestoredFiles(lane.worktreePath);
        const progress: LaneEnvInitProgress = {
          laneId: lane.id,
          steps: [],
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          overallStatus: "completed",
          ...templateLabels,
        };
        progressMap.set(lane.id, progress);
        // Written too: a restart must read this run, not an older failed one.
        progressStore.write(progress);
        clearInitIncomplete(lane.id);
        return progress;
      }

      const keyed = assignBatchKeys(planned);
      const blocking = keyed.filter((entry) => entry.phase !== "background");
      const background = keyed.filter((entry) => entry.phase === "background");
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
      const runPhase = async (entries: PlannedInitStep[], phase: LaneSetupStepPhase): Promise<"ok" | "failed" | "cancelled"> => {
        const groupConcurrency = laneSetupGroupConcurrency(undefined, { phase, isCloud: isAdeCloudComputer() });
        for (const batch of groupBatches(entries)) {
          // Cooperative cancellation point: a queued archive/delete must not wait
          // out the rest of a multi-minute sequence for a lane that is going away.
          if (processes.isCleanupRequested(lane.id)) {
            abortInitForCleanup(progress, lane.id);
            return "cancelled";
          }
          let allOk = true;
          await runWithConcurrency(
            batch,
            batch.length > 1 ? groupConcurrency : 1,
            async (entry) => {
              const step = stepFor.get(entry)!;
              if (!(await runStep(progress, step, () => entry.run(progress, step)))) allOk = false;
            },
            // A teardown's abort kills only the commands running then: a queued
            // step of the group must not start after it, unkillable.
            () => processes.isCleanupRequested(lane.id),
          );
          // A group that all finished well stays a success; the next group's
          // start check (or the run's end) handles the teardown as before.
          const unfinished = !allOk || batch.some((entry) => stepFor.get(entry)!.status === "pending");
          if (unfinished && processes.isCleanupRequested(lane.id)) {
            // The teardown killed these commands: cancelled, not failed. Every
            // failure counts, not only a signalled one: on Windows `taskkill`
            // ends a tree with exit code 1 and no signal.
            for (const entry of batch) {
              const step = stepFor.get(entry)!;
              if (step.status === "failed") {
                step.status = "skipped";
                step.error = CANCELLED_FOR_CLEANUP_MESSAGE;
                delete step.stoppedBySignal;
              }
            }
            abortInitForCleanup(progress, lane.id);
            return "cancelled";
          }
          if (!allOk) return "failed";
        }
        return "ok";
      };

      const restoredFilesFailed = (error: unknown): void =>
        logger.warn("lane_env_init.restored_files_not_put_back", { laneId: lane.id, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
      let putBackRestored: ReturnType<typeof restoredFilesAtSetupStart> | null = null;
      try {
        putBackRestored = restoredFilesAtSetupStart(lane.worktreePath);
      } catch (error) {
        restoredFilesFailed(error);
      }
      const blockingOutcome = await runPhase(blocking, "blocking");
      if (blockingOutcome === "cancelled") return progress;
      try {
        putBackRestored?.(blockingOutcome);
      } catch (error) {
        restoredFilesFailed(error);
      }
      if (blockingOutcome === "failed") {
        // The background steps never started: nothing runs behind the lane.
        delete progress.backgroundStatus;
        markFailed(progress, lane.id);
        return progress;
      }

      progress.blockingDoneAt = new Date().toISOString();
      // Only a new lane's: a setup run again on an older one can overlap with someone's edits.
      if (Date.parse(progress.startedAt) - Date.parse(lane.createdAt) < NEW_LANE_SETUP_MS) {
        void recordSetupFiles(lane.worktreePath, Date.parse(progress.startedAt), Date.parse(progress.blockingDoneAt)).catch((error: unknown) => {
          logger.warn("lane_env_init.setup_files_unrecorded", { laneId: lane.id, error: error instanceof Error ? error.message : String(error) });
        });
      }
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
        const blockingSnapshot = snapshotLaneEnvInitProgress(progress);
        options?.onBlockingDone?.(blockingSnapshot);
        onBlockingDone?.(blockingSnapshot);
        backgroundLanes.set(lane.id, lane.worktreePath);
        try {
          const backgroundOutcome = await runPhase(background, "background");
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
      return live ? snapshotLaneEnvInitProgress(live) : progressStore.read(laneId);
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
    seedSnapshotWorktree,
    initLaneEnvironment: (
      lane: LaneSummary,
      config: LaneEnvInitConfig,
      overrides: LaneOverlayOverrides,
      options?: LaneEnvInitOptions,
    ): Promise<LaneEnvInitProgress> => {
      processes.noteInitStarted(lane.id);
      let releaseEarly: ((progress: LaneEnvInitProgress) => void) | null = null;
      // This run's start, once it reached the blocking boundary: a later run queued on the lane is not this one.
      let detachedStartedAt: string | null = null;
      const early = options?.background === "detach"
        ? new Promise<LaneEnvInitProgress>((resolve) => { releaseEarly = resolve; })
        : null;
      const full = withLaneQueue(lane.id, () =>
        service.initLaneEnvironment(lane, config, overrides, options, (progress) => {
          detachedStartedAt = progress.startedAt;
          releaseEarly?.(progress);
        }),
      ).finally(() => processes.noteInitSettled(lane.id));
      if (!early) return full;
      // Detached: the caller may already be gone when the background part
      // throws, so the run still ends as failed for every reader instead of
      // staying "running" forever.
      full.catch((error) => {
        logger.warn("lane_env_init.detached_run_failed", { laneId: lane.id, error: error instanceof Error ? error.message : String(error) });
        const progress = progressMap.get(lane.id);
        if (progress?.overallStatus !== "running" || !detachedStartedAt || progress.startedAt !== detachedStartedAt) return;
        // Every reader sees where it stopped: the agent's failure notice needs a failed step.
        const message = error instanceof Error ? error.message : String(error);
        for (const step of progress.steps) {
          if (step.status === "running") {
            step.status = "failed";
            step.error = setupStepError(message);
            delete step.detail;
          } else if (step.status === "pending") {
            step.status = "skipped";
          }
        }
        if (progress.backgroundStatus === "running" || progress.backgroundStatus === "pending") progress.backgroundStatus = "failed";
        markFailed(progress, lane.id);
      });
      // Settles at the blocking boundary, or with the whole run when it has no
      // background steps (or stops before reaching them).
      return Promise.race([early, full]);
    },
    cleanupLaneEnvironment: (lane: LaneSummary, config: LaneEnvInitConfig | undefined): Promise<void> => {
      // Raised BEFORE enqueuing so an init already running for this lane sees it
      // at its next step boundary rather than after the whole sequence.
      if (processes.hasInFlightInit(lane.id)) {
        processes.requestCleanup(lane.id);
        logger.warn("lane_env_cleanup.waiting_for_inflight_init", { laneId: lane.id });
      }
      // Stop any setup command (background OR blocking) still running inside
      // this lane's worktree instead of waiting out a multi-minute install for
      // a lane that is being archived or deleted.
      const abortTarget = backgroundLanes.get(lane.id) ?? lane.worktreePath;
      if (abortTarget) processes.abortLaneEnvironment(lane.id, abortTarget);
      return withLaneQueue(lane.id, async () => {
        // Cleared as cleanup starts: a later init for this lane (unarchive,
        // re-init) must not inherit a cancellation meant for this teardown.
        processes.clearCleanupRequest(lane.id);
        try {
          return await service.cleanupLaneEnvironment(lane, config);
        } finally {
          progressStore.forget(lane.id);
        }
      });
    },
  };
}

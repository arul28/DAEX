import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import type {
  EffectiveProjectConfig,
  GetTestLogTailArgs,
  LaneOverlayOverrides,
  LaneSummary,
  ListTestRunsArgs,
  RunTestSuiteArgs,
  StopTestRunArgs,
  TestEvent,
  TestRunStatus,
  TestRunSummary,
  TestSuiteDefinition
} from "../../../shared/types";
import type { Logger } from "../logging/logger";
import type { AdeDb } from "../state/kvDb";
import type { createProjectConfigService } from "../config/projectConfigService";
import type { createLaneService } from "../lanes/laneService";
import { matchLaneOverlayPolicies } from "../config/laneOverlayMatcher";
import { nowIso, resolvePathWithinRoot } from "../shared/utils";
import { KILLED_OUTPUT_WAIT_MS, watchCommandEnd, type CommandEndWatch } from "../shared/commandEnd";
import { resolveCliSpawnInvocation, signalProcessGroup, terminateProcessTree } from "../shared/processExecution";
import { stripHostRuntimeEnv } from "../shared/hostRuntimeEnv";

type ActiveRunEntry = {
  laneId: string;
  runId: string;
  suiteId: string;
  suiteName: string;
  child: ChildProcessByStdio<null, Readable, Readable>;
  watch: CommandEndWatch;
  startedAt: string;
  logPath: string;
  logStream: fs.WriteStream;
  logBytesWritten: number;
  logLimitReached: boolean;
  timeoutTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  stopIntent: "canceled" | "timed_out" | null;
};

const MAX_TEST_LOG_BYTES = 10 * 1024 * 1024;
const TEST_LOG_LIMIT_NOTICE = "\n[DAEX] test log limit reached (10MB). Further output omitted.\n";

/** A process the runner left running holds the output open: this long without a new line ends the run. */
const LEFT_OUTPUT_QUIET_MS = 2_000;
/** The same for one that keeps printing. A suite can have no time limit, so nothing else would end its run. */
const LEFT_OUTPUT_MAX_MS = 60_000;
/** From the polite stop to the kill. */
const STOP_GRACE_MS = 3_000;

/**
 * The runner's whole process group, also when the runner itself has already
 * exited: a server it started can outlive it. Windows finds a tree only through
 * a live runner. Answers false when nothing was left to signal.
 */
function signalRun(child: ActiveRunEntry["child"], signal: NodeJS.Signals | 0): boolean {
  if (process.platform !== "win32" && typeof child.pid === "number") {
    try {
      signalProcessGroup(child.pid, signal);
      return true;
    } catch {
      return false;
    }
  }
  return signal !== 0 && terminateProcessTree(child, signal);
}

function clampMaxBytes(maxBytes: number | undefined, fallback: number): number {
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes)) return fallback;
  return Math.max(1024, Math.min(2_000_000, Math.floor(maxBytes)));
}

function readTail(filePath: string, maxBytes: number): string {
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function createTestService({
  db,
  projectId,
  testLogsDir,
  logger,
  laneService,
  projectConfigService,
  broadcastEvent
}: {
  db: AdeDb;
  projectId: string;
  testLogsDir: string;
  logger: Logger;
  laneService: ReturnType<typeof createLaneService>;
  projectConfigService: ReturnType<typeof createProjectConfigService>;
  broadcastEvent: (ev: TestEvent) => void;
}) {
  const activeRuns = new Map<string, ActiveRunEntry>();

  const writeRunLogChunk = (entry: ActiveRunEntry, chunk: string | Buffer) => {
    if (entry.logLimitReached) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const remaining = MAX_TEST_LOG_BYTES - entry.logBytesWritten;
    if (remaining <= 0) {
      entry.logLimitReached = true;
      try {
        entry.logStream.write(TEST_LOG_LIMIT_NOTICE);
      } catch {
        // ignore
      }
      return;
    }
    if (data.length > remaining) {
      try {
        entry.logStream.write(data.subarray(0, remaining));
        entry.logBytesWritten += remaining;
        entry.logLimitReached = true;
        entry.logStream.write(TEST_LOG_LIMIT_NOTICE);
      } catch {
        // ignore
      }
      return;
    }
    try {
      entry.logStream.write(data);
      entry.logBytesWritten += data.length;
    } catch {
      // ignore
    }
  };

  const persistRunStart = (runId: string, laneId: string, suiteId: string, startedAt: string, logPath: string) => {
    db.run(
      `
        insert into test_runs(id, project_id, lane_id, suite_key, started_at, ended_at, status, exit_code, duration_ms, summary_json, log_path)
        values (?, ?, ?, ?, ?, null, 'running', null, null, null, ?)
      `,
      [runId, projectId, laneId, suiteId, startedAt, logPath]
    );
  };

  const persistRunEnd = ({
    runId,
    status,
    exitCode,
    endedAt,
    durationMs
  }: {
    runId: string;
    status: TestRunStatus;
    exitCode: number | null;
    endedAt: string;
    durationMs: number;
  }) => {
    db.run("update test_runs set ended_at = ?, status = ?, exit_code = ?, duration_ms = ? where id = ?", [
      endedAt,
      status,
      exitCode,
      durationMs,
      runId
    ]);
  };

  const getSuiteMap = (config: EffectiveProjectConfig) => new Map(config.testSuites.map((s) => [s.id, s] as const));

  const getLaneSummary = async (laneId: string): Promise<LaneSummary> => {
    const lanes = await laneService.list({ includeArchived: false, includeStatus: false });
    const lane = lanes.find((entry) => entry.id === laneId);
    if (!lane) throw new Error(`Lane not found: ${laneId}`);
    return lane;
  };

  const getLaneOverlay = async (laneId: string, config: EffectiveProjectConfig): Promise<LaneOverlayOverrides> => {
    const lane = await getLaneSummary(laneId);
    return matchLaneOverlayPolicies(lane, config.laneOverlayPolicies);
  };

  const applySuiteFilter = (suiteIds: string[], overlay: LaneOverlayOverrides): string[] => {
    const allowed = overlay.testSuiteIds;
    if (!allowed || allowed.length === 0) return suiteIds;
    const allowedSet = new Set(allowed);
    return suiteIds.filter((id) => allowedSet.has(id));
  };

  const emitRun = (run: TestRunSummary) => broadcastEvent({ type: "run", run });
  const emitLog = (runId: string, suiteId: string, stream: "stdout" | "stderr", chunk: string) =>
    broadcastEvent({ type: "log", runId, suiteId, stream, chunk, ts: nowIso() });

  const buildRunSummary = (row: {
    id: string;
    suiteId: string;
    laneId: string | null;
    status: TestRunStatus;
    exitCode: number | null;
    durationMs: number | null;
    startedAt: string;
    endedAt: string | null;
    logPath: string;
  }, suiteNameMap: Map<string, string>): TestRunSummary => ({
    id: row.id,
    suiteId: row.suiteId,
    suiteName: suiteNameMap.get(row.suiteId) ?? row.suiteId,
    laneId: row.laneId,
    status: row.status,
    exitCode: row.exitCode,
    durationMs: row.durationMs,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    logPath: row.logPath
  });

  const getRunById = (runId: string, suiteNameMap: Map<string, string>): TestRunSummary | null => {
    const row = db.get<{
      id: string;
      suiteId: string;
      laneId: string | null;
      status: TestRunStatus;
      exitCode: number | null;
      durationMs: number | null;
      startedAt: string;
      endedAt: string | null;
      logPath: string;
    }>(
      `
        select
          id as id,
          suite_key as suiteId,
          lane_id as laneId,
          status as status,
          exit_code as exitCode,
          duration_ms as durationMs,
          started_at as startedAt,
          ended_at as endedAt,
          log_path as logPath
        from test_runs
        where id = ?
        limit 1
      `,
      [runId]
    );
    if (!row) return null;
    return buildRunSummary(row, suiteNameMap);
  };

  const finishRun = (entry: ActiveRunEntry, exitCode: number | null) => {
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    // After a stop the run can end before a process that ignored it: the kill still comes for that one.
    if (entry.killTimer && !signalRun(entry.child, 0)) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }

    const endedAt = nowIso();
    const durationMs = Math.max(0, Date.parse(endedAt) - Date.parse(entry.startedAt));
    let status: TestRunStatus;
    if (entry.stopIntent === "timed_out") status = "timed_out";
    else if (entry.stopIntent === "canceled") status = "canceled";
    else status = exitCode === 0 ? "passed" : "failed";

    writeRunLogChunk(entry, `\n# test run ended at ${endedAt} status=${status} exit=${exitCode ?? "null"}\n`);
    try {
      entry.logStream.end();
    } catch {
      // ignore
    }

    persistRunEnd({ runId: entry.runId, status, exitCode, endedAt, durationMs });
    const summary = getRunById(entry.runId, new Map([[entry.suiteId, entry.suiteName]]));
    if (summary) emitRun(summary);
    activeRuns.delete(entry.runId);

    logger.info("tests.run.finished", {
      runId: entry.runId,
      laneId: entry.laneId,
      suiteId: entry.suiteId,
      status,
      exitCode,
      durationMs
    });
  };

  /** Stops the whole tree. The run ends moments later, also when a process outlives the kill. */
  const stopRun = (entry: ActiveRunEntry, intent: "canceled" | "timed_out") => {
    if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    if (entry.killTimer) clearTimeout(entry.killTimer);
    entry.timeoutTimer = null;
    entry.stopIntent = intent;
    signalRun(entry.child, "SIGTERM");
    entry.killTimer = setTimeout(() => {
      signalRun(entry.child, "SIGKILL");
      entry.killTimer = activeRuns.has(entry.runId) ? setTimeout(() => entry.watch.endNow(), KILLED_OUTPUT_WAIT_MS) : null;
    }, STOP_GRACE_MS);
    entry.watch.stopWaiting();
  };

  const spawnSuite = (laneId: string, suite: TestSuiteDefinition, overlay: LaneOverlayOverrides): TestRunSummary => {
    const runId = randomUUID();
    const startedAt = nowIso();
    const laneRoot = laneService.getLaneWorktreePath(laneId);
    const configuredCwd = overlay.cwd?.trim() ? overlay.cwd : suite.cwd;
    const cwdCandidate = path.isAbsolute(configuredCwd) ? configuredCwd : path.join(laneRoot, configuredCwd);
    let cwd: string;
    try {
      cwd = resolvePathWithinRoot(laneRoot, cwdCandidate);
    } catch {
      throw new Error(`Test suite '${suite.id}' cwd escapes lane workspace`);
    }

    if (!suite.command.length) throw new Error(`Suite '${suite.id}' has an empty command`);

    const suiteDir = path.join(testLogsDir, laneId, suite.id);
    fs.mkdirSync(suiteDir, { recursive: true });
    const logPath = path.join(suiteDir, `${runId}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: "a" });
    const initialLogBytes = (() => {
      try {
        return fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
      } catch {
        return 0;
      }
    })();

    const suiteEnv = stripHostRuntimeEnv({ ...process.env, ...suite.env, ...(overlay.env ?? {}) });
    const invocation = resolveCliSpawnInvocation(suite.command[0]!, suite.command.slice(1), suiteEnv);
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn(invocation.command, invocation.args, {
      cwd,
      env: suiteEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      windowsHide: true,
      // Its own process group, so a stop reaches everything the runner started.
      // Never on Windows: there it would start the runner with no console.
      detached: process.platform !== "win32",
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const onChunk = (stream: "stdout" | "stderr", chunk: string) => {
      writeRunLogChunk(entry, chunk);
      emitLog(runId, suite.id, stream, chunk);
    };
    const watch = watchCommandEnd(child, {
      quietMs: LEFT_OUTPUT_QUIET_MS,
      maxMs: LEFT_OUTPUT_MAX_MS,
      onStdout: (chunk) => onChunk("stdout", String(chunk)),
      onStderr: (chunk) => onChunk("stderr", String(chunk)),
      onError: (err) => {
        writeRunLogChunk(entry, `\n[test run error] ${String(err)}\n`);
        finishRun(entry, null);
      },
      onEnd: ({ code }) => finishRun(entry, code),
    });

    const entry: ActiveRunEntry = {
      laneId,
      runId,
      suiteId: suite.id,
      suiteName: suite.name,
      child,
      watch,
      startedAt,
      logPath,
      logStream,
      logBytesWritten: initialLogBytes,
      logLimitReached: initialLogBytes >= MAX_TEST_LOG_BYTES,
      timeoutTimer: null,
      killTimer: null,
      stopIntent: null
    };

    writeRunLogChunk(entry, `\n# test run start ${startedAt} cmd=${JSON.stringify(suite.command)} cwd=${cwd}\n`);

    activeRuns.set(runId, entry);
    persistRunStart(runId, laneId, suite.id, startedAt, logPath);

    const summary: TestRunSummary = {
      id: runId,
      suiteId: suite.id,
      suiteName: suite.name,
      laneId,
      status: "running",
      exitCode: null,
      durationMs: null,
      startedAt,
      endedAt: null,
      logPath
    };
    emitRun(summary);

    if (suite.timeoutMs && suite.timeoutMs > 0) {
      entry.timeoutTimer = setTimeout(() => {
        // The runner itself is done: its own result counts, and what it left running stays.
        if (!watch.stopWaiting()) stopRun(entry, "timed_out");
      }, suite.timeoutMs);
    }

    logger.info("tests.run.started", { runId, laneId, suiteId: suite.id, cwd, command: suite.command });
    return summary;
  };

  return {
    listSuites(): TestSuiteDefinition[] {
      return projectConfigService.get().effective.testSuites;
    },

    async run(arg: RunTestSuiteArgs): Promise<TestRunSummary> {
      const config = projectConfigService.getEffective();
      const overlay = await getLaneOverlay(arg.laneId, config);
      const suiteMap = getSuiteMap(config);
      const availableSuiteIds = applySuiteFilter(Array.from(suiteMap.keys()), overlay);
      if (!availableSuiteIds.includes(arg.suiteId)) {
        throw new Error(`Test suite '${arg.suiteId}' is disabled by lane overlay policy for this lane`);
      }
      const suite = suiteMap.get(arg.suiteId);
      if (!suite) throw new Error(`Test suite not found: ${arg.suiteId}`);

      const existing = Array.from(activeRuns.values()).find((entry) => entry.laneId === arg.laneId && entry.suiteId === suite.id);
      if (existing) {
        const summary = getRunById(existing.runId, new Map([[suite.id, suite.name]]));
        if (summary) return summary;
      }
      return spawnSuite(arg.laneId, suite, overlay);
    },

    stop(arg: StopTestRunArgs): void {
      const entry = activeRuns.get(arg.runId);
      if (entry) stopRun(entry, "canceled");
    },

    listRuns(arg: ListTestRunsArgs = {}): TestRunSummary[] {
      const config = projectConfigService.get();
      const suiteNameMap = new Map(config.effective.testSuites.map((suite) => [suite.id, suite.name] as const));
      const where: string[] = ["project_id = ?"];
      const params: Array<string | number> = [projectId];
      if (arg.laneId) {
        where.push("lane_id = ?");
        params.push(arg.laneId);
      }
      if (arg.suiteId) {
        where.push("suite_key = ?");
        params.push(arg.suiteId);
      }
      const limit = typeof arg.limit === "number" ? Math.max(1, Math.min(500, arg.limit)) : 120;
      params.push(limit);
      const rows = db.all<{
        id: string;
        suiteId: string;
        laneId: string | null;
        status: TestRunStatus;
        exitCode: number | null;
        durationMs: number | null;
        startedAt: string;
        endedAt: string | null;
        logPath: string;
      }>(
        `
          select
            id as id,
            suite_key as suiteId,
            lane_id as laneId,
            status as status,
            exit_code as exitCode,
            duration_ms as durationMs,
            started_at as startedAt,
            ended_at as endedAt,
            log_path as logPath
          from test_runs
          where ${where.join(" and ")}
          order by started_at desc
          limit ?
        `,
        params
      );
      return rows.map((row) => buildRunSummary(row, suiteNameMap));
    },

    getLogTail({ runId, maxBytes }: GetTestLogTailArgs): string {
      const limit = clampMaxBytes(maxBytes, 220_000);
      const active = activeRuns.get(runId);
      if (active) return readTail(active.logPath, limit);
      const row = db.get<{ log_path: string }>("select log_path from test_runs where id = ? limit 1", [runId]);
      if (!row?.log_path) return "";
      return readTail(row.log_path, limit);
    },

    hasActiveRuns(): boolean {
      return activeRuns.size > 0;
    },

    disposeAll() {
      // Each run is recorded now: the database closes after this.
      for (const entry of [...activeRuns.values()]) {
        try {
          if (!entry.stopIntent && entry.watch.stopWaiting()) continue;
          entry.stopIntent ??= "canceled";
          if (entry.killTimer) clearTimeout(entry.killTimer);
          entry.killTimer = null;
          signalRun(entry.child, "SIGKILL");
          entry.watch.endNow();
        } catch (error) {
          logger.warn("tests.run.dispose_failed", { runId: entry.runId, error: error instanceof Error ? error.message : String(error) });
        }
      }
      activeRuns.clear();
    }
  };
}

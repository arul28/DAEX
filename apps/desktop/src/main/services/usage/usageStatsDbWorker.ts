import { Worker } from "node:worker_threads";
import { markUsageStatsPhase, USAGE_STATS_TIMEOUT } from "../../../shared/usageStatsTimeout";
import type { SqlValue } from "../state/kvDb";

export type DailyUsageDatabase = { dbPath: string; projectId: string };
export type UsageDatabaseRead = DailyUsageDatabase & { signal: AbortSignal };

export type UsageStatsRead =
  | { mode: "all" | "get"; sql: string; params: SqlValue[] }
  | { mode: "close" };

// Only built-ins so packaged CLI and Desktop hosts need no extra worker asset.
// One outstanding statement at a time. The next one depends on the rows
// returned by the previous scans. Keep one WAL snapshot across those reads.
const source = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
function close() {
  parentPort.close();
  const handle = db;
  db = null;
  if (!handle) return;
  // BEGIN may have failed or SQLite may already have rolled back.
  try { handle.exec("ROLLBACK"); } catch {}
  try { handle.close(); } catch { process.exitCode = 1; }
}
try {
  db = new DatabaseSync(workerData.dbPath, { readOnly: true });
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 1000; BEGIN");
  // Pin the snapshot to the project that owns the report. The path can
  // temporarily point elsewhere between the live handle's two checks.
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(workerData.projectId)) {
    throw new Error("Unexpected project database");
  }
  // Startup can defer WAL conversion. With a rollback journal, a writer
  // on the main thread could block waiting for this snapshot while we wait
  // for that same thread to send the next query.
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
    throw new Error("Daily usage reads require WAL");
  }
  parentPort.postMessage("ready");
  parentPort.on("message", ({ mode, sql, params }) => {
    if (mode === "close") return close();
    try {
      const stmt = db.prepare(sql);
      const rows = mode === "get" ? stmt.get(...params) : stmt.all(...params);
      parentPort.postMessage(rows ?? null);
    } catch {
      process.exitCode = 1;
      close();
    }
  });
} catch {
  process.exitCode = 1;
  close();
}
`;

// One WAL snapshot per path, even across a close/reopen. Only a real worker
// exit hands off the slot, never a timeout while SQLite may still be running.
type ReaderQueue = Set<(error?: Error) => void>;
// A null slot is a worker that outlived its shutdown limit. It still owns
// the path, but new reads must fail until SQLite has actually released it.
const readers = new Map<string, ReaderQueue | null>();
const READ_TIMEOUT_MS = 15_000;

export function hasActiveUsageStatsWorker(dbPath: string): boolean {
  return readers.has(dbPath);
}

function waitForReader(queue: ReaderQueue, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    function finish(error?: Error) {
      signal.removeEventListener("abort", cancel);
      queue.delete(finish);
      if (error) reject(error);
      else resolve();
    }
    const cancel = () => finish(new DOMException("Usage statistics read cancelled.", "AbortError"));
    signal.addEventListener("abort", cancel, { once: true });
    queue.add(finish);
  });
}

export async function runUsageStatsReads<T>(
  { dbPath, projectId, signal }: UsageDatabaseRead,
  prepare: () => Generator<UsageStatsRead, T, unknown>,
): Promise<T> {
  signal.throwIfAborted();
  const queue = readers.get(dbPath);
  if (queue === null) throw new Error("Usage statistics reader is still shutting down.");
  if (queue) await waitForReader(queue, signal);
  else readers.set(dbPath, new Set());

  function release() {
    const next = readers.get(dbPath)?.values().next().value;
    if (next) next();
    else readers.delete(dbPath);
  }

  // Never propagate raw SQLite errors, which can contain paths or query text.
  const readFailed = new Error("Usage statistics could not be read.");
  let worker: Worker;
  let plan: Generator<UsageStatsRead, T, unknown>;
  try {
    signal.throwIfAborted();
    plan = prepare();
  } catch (error) {
    release();
    throw error;
  }
  try {
    worker = new Worker(source, { eval: true, workerData: { dbPath, projectId } });
  } catch {
    release();
    throw readFailed;
  }
  worker.once("exit", release);

  return new Promise<T>((resolve, reject) => {
    let ready = false;
    let closing = false;
    let settled = false;
    let failure: Error | undefined;
    let shutdownLimit: ReturnType<typeof setTimeout> | undefined;
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => {
      const error = new Error(USAGE_STATS_TIMEOUT);
      markUsageStatsPhase(error, closing ? "close" : ready ? "read" : "init");
      stop(error);
    }, READ_TIMEOUT_MS);
    deadline.unref();
    const onAbort = () => stop(new DOMException("Usage statistics read cancelled.", "AbortError"));

    function stop(error: Error) {
      if (failure || settled) return;
      failure = error;
      // Give the current statement a chance to release the WAL snapshot.
      // Wait for exit even after requesting termination. Only a wedged reader
      // may outlive this wait, bounded below the 3 s project teardown limit.
      forceStop = setTimeout(() => {
        void worker.terminate().catch(() => undefined);
        worker.unref();
      }, 2_000);
      shutdownLimit = setTimeout(() => {
        // Only active scans spend their read budget. If the active reader
        // cannot stop, reject the queue rather than leaving it waiting forever.
        const waiting = readers.get(dbPath);
        readers.set(dbPath, null);
        for (const finish of waiting ?? []) finish(readFailed);
        settle(1);
      }, 2_500);
      forceStop.unref();
      shutdownLimit.unref();
      if (!closing) {
        closing = true;
        try {
          worker.postMessage({ mode: "close" });
        } catch {
          // The port can close during cancellation. Exit and the timers above still settle the read.
        }
      }
    }

    function advance(rows: unknown) {
      if (closing) return;
      // The first query is already queued. Only row objects, arrays or null
      // are query results, so this signal must not advance the plan.
      if (rows === "ready") {
        ready = true;
        return;
      }
      try {
        const step = plan.next(rows);
        if (step.done) return stop(readFailed);
        closing = step.value.mode === "close";
        worker.postMessage(step.value);
      } catch {
        stop(readFailed);
      }
    }

    const onFailure = () => stop(readFailed);

    function settle(code: number) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(forceStop);
      clearTimeout(shutdownLimit);
      signal.removeEventListener("abort", onAbort);
      worker.off("message", advance);
      worker.off("messageerror", onFailure);
      worker.off("exit", settle);
      worker.off("error", onFailure);
      // A late native error after the shutdown limit must not crash the host.
      worker.on("error", () => undefined);
      if (failure || code !== 0 || !closing) {
        reject(failure ?? readFailed);
        return;
      }
      // Resume final aggregation only after SQLite has released all handles.
      try {
        const result = plan.next();
        if (result.done) resolve(result.value);
        else reject(readFailed);
      } catch (error) {
        reject(error);
      }
    }

    signal.addEventListener("abort", onAbort, { once: true });
    worker.on("message", advance);
    worker.on("error", onFailure);
    worker.on("messageerror", onFailure);
    worker.once("exit", settle);
    worker.unref();
    advance(undefined);
  });
}

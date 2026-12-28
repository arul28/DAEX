import { Worker } from "node:worker_threads";
import type { SqlValue } from "../state/kvDb";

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
  db = new DatabaseSync(workerData, { readOnly: true });
  db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 1000; BEGIN");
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

export function runUsageStatsReads<T>(
  dbPath: string,
  signal: AbortSignal,
  plan: Generator<UsageStatsRead, T, unknown>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    // Never propagate raw SQLite errors, which can contain paths or query text.
    const readFailed = new Error("Usage statistics could not be read.");
    let worker: Worker;
    try {
      worker = new Worker(source, { eval: true, workerData: dbPath });
    } catch {
      reject(readFailed);
      return;
    }

    let closing = false;
    let settled = false;
    let failure: Error | undefined;
    let shutdownLimit: ReturnType<typeof setTimeout> | undefined;
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => stop(new Error("Usage statistics read timed out.")), 15_000);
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
      shutdownLimit = setTimeout(() => settle(1), 2_500);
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

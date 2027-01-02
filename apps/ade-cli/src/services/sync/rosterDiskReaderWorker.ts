import { Worker } from "node:worker_threads";
import { NOT_A_VERIFY_LANE_SQL } from "../../../../desktop/src/shared/laneCreator";

/** Cached table presence + projection SQL per project database schema. */
export type RosterWorkerCachedDbSchema = {
  hasLanes: boolean;
  hasLaneCreator: boolean;
  hasTerminalSessions: boolean;
  hasPullRequests: boolean;
  terminalSessionSelectSql: string | null;
};

export type RosterWorkerReadResult =
  | {
    ok: true;
    schemaVersion: number | null;
    schema: RosterWorkerCachedDbSchema;
    lanes: unknown[];
    chats: unknown[];
    pullRequests: unknown[];
  }
  | {
    ok: false;
    error: {
      message: string;
      code?: unknown;
      errcode?: unknown;
      errstr?: unknown;
    };
  };

type PendingRequest = {
  resolve: (result: RosterWorkerReadResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
};

const WORKER_IDLE_TTL_MS = 30_000;
const WORKER_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Inline CommonJS worker script executed via `new Worker(script, { eval: true })`.
 * Uses only Node built-ins (`node:worker_threads`, `node:sqlite`) so it works
 * identically under tsx/vitest, tsup bundles, and Node SEA binaries with zero
 * external path resolution. Opens each SQLite DB read-only, runs the roster
 * queries, and closes the handle in `finally` before replying so Windows file
 * move/delete is never blocked.
 */
const ROSTER_DISK_READER_SCRIPT = `"use strict";
const { parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

function buildTerminalSessionSelectSql(sessionColumns) {
  const col = (name) => (sessionColumns.has(name) ? name : "null as " + name);
  return \`
    select id, lane_id, \${col("chat_session_id")}, tool_type, title, status, ended_at, last_output_preview,
           last_output_at, pinned, exit_code, started_at,
           \${col("settled_at")}, \${col("status_note")}, \${col("work_group_json")}, \${col("lead_json")}, \${col("activity_status_json")}, \${col("activity_status_changed_at")}, \${col("attention_requested_at")},
           \${col("attention_message")}, \${col("last_turn_failed_at")},
           \${col("snoozed_until")}, \${col("snoozed_at")}, \${col("resume_metadata_json")}
    from terminal_sessions
    where archived_at is null
  \`;
}

const NOT_A_VERIFY_LANE = ${JSON.stringify(`and ${NOT_A_VERIFY_LANE_SQL}`)};

function readSchema(db) {
  const present = new Set(
    db.prepare("select name from sqlite_master where type = 'table' and name in ('lanes', 'terminal_sessions', 'pull_requests')")
      .all()
      .map((row) => row.name),
  );
  const hasLanes = present.has("lanes");
  const hasLaneCreator = hasLanes
    && db.prepare("pragma table_info(lanes)").all().some((row) => row.name === "created_by_json");
  const hasTerminalSessions = present.has("terminal_sessions");
  const hasPullRequests = present.has("pull_requests");
  const terminalSessionSelectSql = hasTerminalSessions
    ? buildTerminalSessionSelectSql(new Set(db.prepare("pragma table_info(terminal_sessions)").all().map((row) => row.name)))
    : null;
  return { hasLanes, hasLaneCreator, hasTerminalSessions, hasPullRequests, terminalSessionSelectSql };
}

parentPort.on("message", (msg) => {
  const { id, dbPath, busyTimeoutMs, cachedSchema } = msg;
  let db = null;
  let response = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = " + Math.max(0, Math.floor(Number(busyTimeoutMs) || 0)));
    const versionRow = db.prepare("pragma schema_version").get();
    const schemaVersion = typeof versionRow?.schema_version === "number" ? versionRow.schema_version : null;
    const schema = (cachedSchema && schemaVersion !== null && cachedSchema.schemaVersion === schemaVersion)
      ? cachedSchema.schema
      : readSchema(db);
    if (!schema.hasLanes) {
      response = { id, ok: true, schemaVersion, schema, lanes: [], chats: [], pullRequests: [] };
    } else {
      const lanes = db.prepare(\`
        select id, name, color, icon, lane_type, branch_ref,
               worktree_path, attached_root_path, status, archived_at, created_at
        from lanes
        where coalesce(status, 'active') != 'archived'
          and archived_at is null
          \${schema.hasLaneCreator ? NOT_A_VERIFY_LANE : ""}
      \`).all();
      const chats = schema.hasTerminalSessions && schema.terminalSessionSelectSql
        ? db.prepare(schema.terminalSessionSelectSql).all()
        : [];
      const pullRequests = schema.hasPullRequests
        ? db.prepare(\`
            select lane_id, state, checks_status, review_status
            from pull_requests
            where state in ('open', 'draft')
          \`).all()
        : [];
      response = { id, ok: true, schemaVersion, schema, lanes, chats, pullRequests };
    }
  } catch (error) {
    response = {
      id,
      ok: false,
      error: {
        message: error instanceof Error ? error.message : String(error),
        code: error && typeof error === "object" ? error.code : undefined,
        errcode: error && typeof error === "object" ? error.errcode : undefined,
        errstr: error && typeof error === "object" ? error.errstr : undefined,
      },
    };
  } finally {
    try { db?.close(); } catch {}
  }
  parentPort.postMessage(response);
});
`;

let activeWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;
let workerUnsupported = false;
const pending = new Map<number, PendingRequest>();

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTerminate(): void {
  clearIdleTimer();
  if (!activeWorker || pending.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0 && activeWorker) {
      const worker = activeWorker;
      activeWorker = null;
      void worker.terminate().catch(() => undefined);
    }
  }, WORKER_IDLE_TTL_MS);
  idleTimer.unref?.();
}

function resetWorker(markUnsupported = false): void {
  clearIdleTimer();
  const worker = activeWorker;
  activeWorker = null;
  if (markUnsupported) workerUnsupported = true;
  if (worker) {
    void worker.terminate().catch(() => undefined);
  }
  for (const [id, req] of pending) {
    clearTimeout(req.timer);
    pending.delete(id);
    req.resolve(null);
  }
}

function ensureWorker(): Worker | null {
  if (workerUnsupported) return null;
  if (activeWorker) return activeWorker;
  try {
    const worker = new Worker(ROSTER_DISK_READER_SCRIPT, { eval: true });
    worker.on("message", (msg: { id: number } & RosterWorkerReadResult) => {
      const req = pending.get(msg.id);
      if (!req) return;
      clearTimeout(req.timer);
      pending.delete(msg.id);
      if (msg.ok) {
        req.resolve({
          ok: true,
          schemaVersion: msg.schemaVersion,
          schema: msg.schema,
          lanes: msg.lanes,
          chats: msg.chats,
          pullRequests: msg.pullRequests,
        });
      } else {
        req.resolve({ ok: false, error: msg.error });
      }
      scheduleIdleTerminate();
    });
    worker.on("error", () => {
      resetWorker(false);
    });
    worker.on("exit", () => {
      if (activeWorker === worker) {
        resetWorker(false);
      }
    });
    // Call `unref()` AFTER attaching `"message"` listeners (Node re-refs the
    // worker when a message listener is added) so an idle worker never keeps
    // the process alive.
    worker.unref();
    activeWorker = worker;
    return worker;
  } catch {
    workerUnsupported = true;
    return null;
  }
}

/**
 * Run a read-only SQLite roster query off the Brain event loop.
 * Returns `null` when worker threads are unavailable or the worker fails/times
 * out, signalling the caller to fall back cleanly to synchronous read.
 */
export async function readRosterDbOffThread(args: {
  dbPath: string;
  busyTimeoutMs: number;
  cachedSchema?: { schemaVersion: number; schema: RosterWorkerCachedDbSchema } | null;
}): Promise<RosterWorkerReadResult | null> {
  const worker = ensureWorker();
  if (!worker) return null;
  clearIdleTimer();
  const id = nextRequestId++;
  return await new Promise<RosterWorkerReadResult | null>((resolve) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      resetWorker(false);
      resolve(null);
    }, WORKER_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    pending.set(id, { resolve, timer });
    try {
      worker.postMessage({
        id,
        dbPath: args.dbPath,
        busyTimeoutMs: args.busyTimeoutMs,
        cachedSchema: args.cachedSchema ?? null,
      });
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      resetWorker(false);
      resolve(null);
    }
  });
}

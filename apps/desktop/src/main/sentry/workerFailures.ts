/**
 * Failures inside the forked SDK workers (Cursor, Droid, Pi, Copilot), reported from
 * the parent.
 *
 * The workers carry no Sentry SDK of their own: loading one costs hundreds of
 * milliseconds on every chat start on Windows. They already post their errors
 * and unhandled failures to the parent as `log` messages, which the pools
 * write to the logger at `warn` (a worker's `error` is downgraded there, since
 * the request failure that follows is what the user sees). This turns the ones
 * that mean a bug into Sentry issues, grouped per worker and message.
 */
import { crashExit, reportChildExit } from "./childExit";
import { captureProblem } from "../../shared/sentry/capture";

type WorkerLogMessage = { level?: string; message?: unknown; detail?: unknown };

const UNHANDLED_ORIGINS = new Set(["uncaughtException", "unhandledRejection"]);

export function captureWorkerFailure(worker: "cursor" | "droid" | "pi" | "copilot", message: WorkerLogMessage): void {
  const rawOrigin = (message.detail as { origin?: unknown } | null | undefined)?.origin;
  const origin = typeof rawOrigin === "string" && UNHANDLED_ORIGINS.has(rawOrigin) ? rawOrigin : null;
  if (message.level !== "error" && !origin) return;
  const text = typeof message.message === "string" ? message.message : "SDK worker failure";
  captureProblem(text, {
    tags: { process: `worker:${worker}`, ...(origin ? { "worker.origin": origin } : {}) },
    extra: { detail: message.detail ?? null },
    fingerprint: ["worker", worker, text],
  });
}

// An initialized worker can die between requests without sending a last
// IPC message. Pending requests (including sends) already reject into
// provider or caller reporting, so leave their failures to those paths.
export function trackWorkerExits(worker: "cursor" | "droid" | "pi") {
  let lastReportedLog = -Infinity;
  return {
    ready: false,
    log(message: WorkerLogMessage): void {
      const origin = (message.detail as { origin?: unknown } | null)?.origin;
      if (message.level === "error" || (typeof origin === "string" && UNHANDLED_ORIGINS.has(origin))) {
        lastReportedLog = performance.now();
      }
      captureWorkerFailure(worker, message);
    },
    exit(code: number | null, signal: NodeJS.Signals | null, pendingCount: number): void {
      if (!this.ready || pendingCount > 0) return;
      const reason = crashExit(code, signal);
      if (!reason) return;
      // Cursor posts the unhandled failure and exits with 1 shortly after.
      // An earlier, unrelated error log must not mask a later native crash.
      if (code === 1 && performance.now() - lastReportedLog < 5_000) return;
      reportChildExit(`${worker}_${reason}`);
    },
  };
}

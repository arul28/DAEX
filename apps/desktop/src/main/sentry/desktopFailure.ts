import { captureProblem, isSentryActive, wasReportedToSentry } from "../../shared/sentry/capture";
import { isExpectedFailure, isExpectedOutcome, isProgrammingError } from "../../shared/sentry/expectedFailure";
import { createEventLimiter } from "../../shared/sentry/guardrails";
import {
  ISOLATED_FAILURES,
  ACCOUNT_CALL_OPERATIONS,
  type AccountFailureCause,
  type AutoSaveStageCause,
  type AutoSaveStageOp,
} from "../../shared/sentry/isolatedFailures";

const failures = ISOLATED_FAILURES.desktop_failure;
const limiter = createEventLimiter({ perFingerprintPerHour: 1, totalPerHour: 12 });
const ioErrors = ["EACCES", "EPERM", "EIO", "ENOENT", "EROFS", "ENOSPC", "EMFILE", "ENOMEM"];

/** Also useful for enriching existing captures without changing their grouping. */
export function failureReason(error: unknown): string {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  if (typeof code === "string" && ioErrors.includes(code)) return code;
  if (typeof code === "string" && code.startsWith("SQLITE_")) return "sqlite";
  if (code === "bad_response") return "bad_response";
  if (status === 500 || status === 501 || status === 502 || status === 503 || status === 504) return `http_${status}`;
  if (typeof status === "number" && status >= 500) return "server_error";
  return isProgrammingError(error) ? "defect" : "unexpected";
}

type Details = {
  outcome?: "failed" | "saved_local" | "unavailable" | "not_filed" | "account_row_left" | "chats_left"
    | "unknown" | "moved" | "interrupted" | "blocked" | "sync_disabled" | "table_degraded" | "trigger_left";
  route?: "project" | "machine";
  reason?: "exit" | "invalid_tally";
  operation?: unknown;
  trigger?: "turn_end" | "turn_error" | "periodic_10m";
  retry?: "initial" | "after_wait";
  /** Auto-save staging failures only: sub-operation and closed git failure class. */
  stage_op?: AutoSaveStageOp;
  stage_cause?: AutoSaveStageCause;
  /** Account settings and vault only: pool mode at failure reporting time and likely cause. */
  runtime_mode?: "primary" | "isolated" | "app_fallback";
  cause?: AccountFailureCause;
};

/**
 * Only at a terminal catch or negative answer that won't reach IPC capture.
 * Autosave also runs in the brain. No Electron dependencies or raw errors.
 */
export function reportDesktopFailure(
  stage: keyof typeof failures, kind: string, error?: unknown, details: Details = {},
): void {
  try {
    if (!isSentryActive() || !(failures[stage] as readonly string[]).includes(kind)) return;
    if (error != null && (wasReportedToSentry(error) || isExpectedOutcome(error) || isExpectedFailure(error))) return;
    if (error instanceof Error && (error.name === "AbortError" || error.name === "CanceledError" || error.name === "CancellationError")) return;
    const status = (error as { status?: unknown } | null)?.status;
    if (stage.startsWith("cloud_") && typeof status === "number"
      && (status === 0 || (status >= 400 && status < 500) || [502, 503, 504].includes(status))) return;
    const { operation, stage_op, stage_cause, ...tags } = details;
    if (!limiter.admit(`${stage}.${kind}`)) return;
    const isAutoSaveStage = stage === "auto_save" && kind === "stage";
    captureProblem("DAEX operation failed", {
      fingerprint: ["desktop", stage, kind],
      tags: {
        daex_isolated: "desktop_failure", area: "desktop", stage, failure_kind: kind,
        outcome: "failed", ...tags,
        ...(isAutoSaveStage ? { stage_op, stage_cause } : {}),
        reason: details.reason ?? (error != null ? failureReason(error) : undefined),
        operation: typeof operation === "string" && ACCOUNT_CALL_OPERATIONS.includes(operation) ? operation : undefined,
      },
    });
  } catch {
    // Diagnostics must never change the caller's result or retry decision.
  }
}

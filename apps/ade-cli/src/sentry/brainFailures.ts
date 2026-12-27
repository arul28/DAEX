import { isSqliteBusyOrLockedError } from "../../../desktop/src/main/services/state/sqliteErrors";
import { captureProblem, isSentryActive, wasReportedToSentry } from "../../../desktop/src/shared/sentry/capture";
import { isExpectedFailure, isExpectedOutcome, isProgrammingError } from "../../../desktop/src/shared/sentry/expectedFailure";
import { createEventLimiter, isIgnoredEvent, type EventLimiter } from "../../../desktop/src/shared/sentry/guardrails";

type Stage = "serve" | "sync_initialize" | "paired_rpc" | "command" | "file_request" | "host_apply" | "peer_apply";

let limiter: EventLimiter | undefined;
const reported = new WeakSet<Error>();

// The desktop and embedded hosts also import these services. Only a full
// serve process with its existing release and consent checks may opt in.
export function startBrainFailureReporting(): void {
  if (isSentryActive()) limiter ??= createEventLimiter({ perFingerprintPerHour: 1, totalPerHour: 12 });
}

// The project-open logger reported the cause before replacing it with an
// authored recovery error. Keep this local to the new boundaries.
export function noteLoggedBrainFailure(error: Error): void {
  if (limiter) reported.add(error);
}

function failureKind(stage: Stage, error: Error): string | null {
  const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown };
  if (isExpectedOutcome(error) || isExpectedFailure(error)
    || isIgnoredEvent({ exception: { values: [{ type: error.name, value: error.message }] } })
    || isSqliteBusyOrLockedError(error)
    || /^(?:AbortError|TimeoutError)$/.test(error.name)
    || /^(?:fetch failed|database is not open|database is closed|operation (?:cancelled|canceled))\b/i.test(error.message)
    || /\bSQLITE_(?:ABORT|INTERRUPT|FULL)\b/i.test(error.message)) return null;

  // kvDb's statement wrapper keeps the SQLite result number, but can
  // discard the Node error code. Ignore interrupted work and full disks.
  if (typeof errcode === "number") {
    if ([4, 9, 13].includes(errcode & 0xff)) return null;
    return "sqlite";
  }
  if (typeof code === "string" && code) {
    if (/^SQLITE_(?:BUSY|LOCKED|ABORT|INTERRUPT|FULL)(?:_|$)/.test(code)) return null;
    if (/^(?:ERR_SQLITE_|SQLITE_)/.test(code) || code === "db_integrity") return "sqlite";
    if (stage === "serve" && ["migration_incomplete", "migration_unknown_state"].includes(code)) return "migration";
    if (["EIO", "EMFILE", "ENFILE", "ENOMEM"].includes(code)) return "resource";
    if (["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED"].includes(code)) return "module";
    if (code === "ERR_INTERNAL_ASSERTION" || code === "ERR_ASSERTION") return "assertion";
    // A domain refusal, file permission, disappearing file or network errno.
    return null;
  }
  if (typeof code === "number") return null;
  if (isProgrammingError(error) || error.name === "URIError") {
    const name = error.name;
    return typeof name === "string" && /^(?:Type|Range|Reference|Syntax|Eval|URI)Error$/.test(name) ? name : "sqlite";
  }
  // Commands frequently reject with plain Error for validation or policy.
  // Only startup and initial role selection have no caller-supplied operation.
  return stage === "serve" || stage === "sync_initialize" ? "unexpected" : null;
}

export function reportBrainFailure(stage: Stage, error: unknown): void {
  try {
    if (!limiter || !(error instanceof Error) || reported.has(error) || wasReportedToSentry(error)) return;
    const kind = failureKind(stage, error);
    if (!kind || !limiter.admit(`${stage}:${kind}`)) return;
    // The error, stack, method, command, peer and payload can all contain
    // private data. Construct a fresh problem from closed values only.
    reported.add(error);
    captureProblem("DAEX operation failed", {
      level: stage === "serve" ? "fatal" : "error",
      tags: { daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind },
      fingerprint: ["brain", stage, kind],
    });
  } catch {
    // Reporting must never change a reply, startup failure or retry.
  }
}

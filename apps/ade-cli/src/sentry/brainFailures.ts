import { isSqliteBusyOrLockedError } from "../../../desktop/src/main/services/state/sqliteErrors";
import { captureProblem, isSentryActive, wasReportedToSentry } from "../../../desktop/src/shared/sentry/capture";
import { isExpectedFailure, isExpectedOutcome, isProgrammingError } from "../../../desktop/src/shared/sentry/expectedFailure";
import { createEventLimiter, isIgnoredEvent, type EventLimiter } from "../../../desktop/src/shared/sentry/guardrails";
import { BRAIN_STARTUP_PACKAGES, type BrainStartupStep } from "../../../desktop/src/shared/sentry/isolatedFailures";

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

// The shared filter only retains these closed codes. Do not attach a
// platform message, SQL statement or the full recovery record.
const detailCodes = new Set([
  "EIO", "EMFILE", "ENFILE", "ENOMEM", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED",
  "ERR_INTERNAL_ASSERTION", "ERR_ASSERTION", "db_integrity", "migration_incomplete", "migration_unknown_state",
]);
const sqliteDetails = new Map([
  [1, "SQLITE_ERROR"], [8, "SQLITE_READONLY"], [10, "SQLITE_IOERR"], [11, "SQLITE_CORRUPT"],
  [14, "SQLITE_CANTOPEN"], [19, "SQLITE_CONSTRAINT"], [21, "SQLITE_MISUSE"], [26, "SQLITE_NOTADB"],
]);

function detailCode(error: Error, recoveryCode?: string): string | undefined {
  const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown };
  if (typeof errcode === "number") return sqliteDetails.get(errcode & 0xff);
  if (typeof code === "string" && detailCodes.has(code)) return code;
  if (typeof code === "string" && code.startsWith("SQLITE_")) {
    for (const key of sqliteDetails.values()) if (code === key || code.startsWith(key + "_")) return key;
  }
  if (recoveryCode && detailCodes.has(recoveryCode)) return recoveryCode;
  return undefined;
}

// Only classify the requested specifier. Importer paths and require stacks
// can name unrelated packages, and even the specifier itself can be private.
function moduleTarget(error: Error, code?: string): string {
  if (code === "ERR_DLOPEN_FAILED") return "native";
  try {
    const line = error.message.slice(0, 1024).split(/[\r\n]/, 1)[0];
    const target = /^Cannot find (?:module|package) (['"])([^'"]+)\1(?: imported from .+)?$/.exec(line)?.[2];
    if (!target) return "unknown";
    const absolute = /^(?:[a-z]:[\\/]|[\\/]|file:)/i.test(target);
    if (absolute || /^\.{1,2}(?:[\\/]|$)/.test(target)) {
      if (/\.node$/i.test(target)) return "native";
      return absolute ? "absolute_file" : "relative_file";
    }
    return BRAIN_STARTUP_PACKAGES.find((name) => target === name || target.startsWith(name + "/")) ?? "other_package";
  } catch {
    return "unknown";
  }
}

export function reportBrainFailure(stage: Stage, error: unknown, recoveryCode?: string, startupStep?: BrainStartupStep): void {
  try {
    if (!limiter || !(error instanceof Error) || reported.has(error) || wasReportedToSentry(error)) return;
    const kind = failureKind(stage, error);
    if (!kind || !limiter.admit(`${stage}:${kind}`)) return;
    // The error, stack, method, command, peer and payload can all contain
    // private data. Construct a fresh problem from closed values only.
    reported.add(error);
    const detail = detailCode(error, recoveryCode);
    captureProblem("DAEX operation failed", {
      level: stage === "serve" ? "fatal" : "error",
      tags: {
        daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind,
        detail_code: detail,
        ...(stage === "serve" && kind === "module" ? {
          startup_step: startupStep, module_target: moduleTarget(error, detail),
        } : {}),
      },
      fingerprint: ["brain", stage, kind],
    });
  } catch {
    // Reporting must never change a reply, startup failure or retry.
  }
}

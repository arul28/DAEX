import { captureProblem, isSentryActive, wasReportedToSentry } from "../../../shared/sentry/capture";
import { isExpectedOutcome } from "../../../shared/sentry/expectedFailure";
import { createEventLimiter } from "../../../shared/sentry/guardrails";
import type { ISOLATED_FAILURES, SnapshotFailure } from "../../../shared/sentry/isolatedFailures";

export type BrainServiceFailure = typeof ISOLATED_FAILURES.brain_failure;

const limiter = createEventLimiter({
  perFingerprintPerHour: 1, perFingerprintPerDay: 3, totalPerHour: 8, totalPerDay: 20,
});

/** Only swallowed failures. Never attach an exception, a response, or a record to the issue. */
export function reportBrainServiceProblem<S extends keyof BrainServiceFailure>(
  stage: S, kind: BrainServiceFailure[S][number], snapshotFailure?: SnapshotFailure,
): void {
  try {
    // Some services (notably the provider registry) are also loaded in desktop main.
    if (process.versions.electron && process.env.ELECTRON_RUN_AS_NODE !== "1") return;
    if (!isSentryActive() || !limiter.admit(`${stage}:${kind}`)) return;
    captureProblem("DAEX operation failed", {
      tags: {
        daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind,
        ...(stage === "account_publish" && kind === "snapshot_stalled" && snapshotFailure
          ? { snapshot_failure: snapshotFailure } : {}),
      },
      fingerprint: ["brain", stage, kind],
    });
  } catch {
    // Reporting must never interrupt a fallback, a retry or cleanup.
  }
}

/** Move and stop operations can also fail on ordinary permissions, connectivity or user choices. */
export function isLocalServiceDefect(error: unknown): boolean {
  try {
    if (!(error instanceof Error) || wasReportedToSentry(error) || isExpectedOutcome(error)) return false;
    if (error instanceof TypeError) return error.message !== "fetch failed";
    const code = (error as NodeJS.ErrnoException).code;
    return error instanceof ReferenceError || error instanceof SyntaxError || error instanceof RangeError
      || code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB" || code === "EIO";
  } catch {
    return false;
  }
}

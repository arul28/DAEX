import { captureProblem, isSentryActive, wasReportedToSentry } from "../../../desktop/src/shared/sentry/capture";
import { isExpectedOutcome } from "../../../desktop/src/shared/sentry/expectedFailure";
import { createEventLimiter } from "../../../desktop/src/shared/sentry/guardrails";
import type { ISOLATED_FAILURES } from "../../../desktop/src/shared/sentry/isolatedFailures";

type ServiceFailure = typeof ISOLATED_FAILURES.brain_failure;

const limiter = createEventLimiter({
  perFingerprintPerHour: 1, perFingerprintPerDay: 3, totalPerHour: 8, totalPerDay: 20,
});

/** Only swallowed failures. Never attach an exception, a response, or a record to the issue. */
export function reportBrainServiceProblem<S extends keyof ServiceFailure>(stage: S, kind: ServiceFailure[S][number]): void {
  try {
    // Some services (notably the provider registry) are also loaded in desktop main.
    if (process.versions.electron && process.env.ELECTRON_RUN_AS_NODE !== "1") return;
    if (!isSentryActive() || !limiter.admit(`${stage}:${kind}`)) return;
    captureProblem("DAEX operation failed", {
      tags: { daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind },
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

type SyncStage = "account_publish" | "settings_sync" | "vault_sync" | "passwords_sync";
export type SyncFault<S extends SyncStage> = ServiceFailure[S][number] | null;

/** Count completed attempts, never ticks, joined callers, or elapsed time alone. */
export function createSyncStallTracker<S extends SyncStage>(stage: S) {
  let episode: { fault: SyncFault<S>; first: number; last: number; attempts: number; reported: boolean } | null = null;
  return (fault: SyncFault<S>, now = Date.now()): void => {
    if (!fault) {
      episode = null;
      return;
    }
    // Allow the cache's ten-minute maximum backoff, but discard stale observations after sleep.
    if (episode?.fault !== fault || now < episode.last || now - episode.last > 15 * 60_000) {
      episode = { fault, first: now, last: now, attempts: 1, reported: false };
      return;
    }
    episode.last = now;
    episode.attempts += 1;
    if (!episode.reported && episode.attempts >= 3 && now - episode.first >= 5 * 60_000) {
      episode.reported = true;
      reportBrainServiceProblem(stage, fault);
    }
  };
}

export function syncRequestFault(operation: "pull" | "upload", error: unknown) {
  try {
    if (!(error instanceof Error) || wasReportedToSentry(error)) return null;
    if ((error.name === "PushRelayUnreachableError" && (error as NodeJS.ErrnoException).code === "invalid_response")
      || (operation === "upload" && error.message === "Account relay returned an incomplete write response.")) {
      return `${operation}_stalled_invalid_response` as const;
    }
    if (isLocalServiceDefect(error)) return `${operation}_stalled_defect` as const;
  } catch {
    // An unknown thrown value is not evidence of a broken response.
  }
  return null;
}

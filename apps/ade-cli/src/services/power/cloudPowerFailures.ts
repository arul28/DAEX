import { captureProblem, isSentryActive } from "../../../../desktop/src/shared/sentry/capture";
import type { ISOLATED_FAILURES } from "../../../../desktop/src/shared/sentry/isolatedFailures";

type BrainFailures = typeof ISOLATED_FAILURES.brain_failure;

/** No provider messages, URLs, arbitrary codes or computer identifiers. */
export function idleSleepFailure(error: unknown) {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  const httpStatus = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
  switch (code) {
    case "signed_out": case "no_access": case "unreadable":
    case "computer_busy": case "cancelled": case "network": case "timeout": case "token_timeout":
      return { reason: code, httpStatus } as const;
    default:
      return { reason: httpStatus === null ? "unknown" : httpStatus >= 500 ? "server" : "refused", httpStatus } as const;
  }
}

/** Per guard, at most one isolated issue per day. Individual warnings keep their own details. */
export function createCloudPowerFailures<S extends "cloud_memory_guard" | "cloud_idle_sleep">(stage: S) {
  const memory = stage === "cloud_memory_guard";
  const threshold = memory ? 2 : 3;
  const windowMs = (memory ? 10 : 30) * 60_000;
  let failures: number[] = [];
  let lastReport = -Infinity;
  const reset = () => { failures.length = 0; };
  const record = (kind: BrainFailures[S][number], at: number): number => {
    if (!isSentryActive()) {
      reset();
      return 0;
    }
    failures = failures.filter((time) => time <= at && at - time <= windowMs);
    failures.push(at);
    if (failures.length > threshold) failures.shift();
    if (failures.length === threshold && at - lastReport >= 24 * 60 * 60_000) {
      lastReport = at;
      try {
        captureProblem("DAEX operation failed", {
          tags: { daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind },
          fingerprint: ["brain", stage, kind],
        });
      } catch {
        // Diagnostics must never hold a freeze or interrupt delivery of a chat notice.
      }
    }
    return failures.length;
  };
  return { record, reset };
}

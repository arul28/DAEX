import { captureProblem, isSentryActive } from "./sentry/capture";
import { createEventLimiter } from "./sentry/guardrails";

export type InstallFailureStep = "predecessor_exit" | "replacement_pid" | "replacement_responsive"
  | "launchd_register" | "entrypoint_too_old" | "command_error" | "timeout" | "command_failed";

type UpdateFailure =
  | ["download", "permission"]
  | ["verification", "signature" | "verification"]
  | ["install", "installer"]
  | ["handoff", "prepare_failed" | "handoff_failed"]
  | ["recovery", "plan_failed" | "invalid_manifest"]
  | ["ownership", "fix_failed"];

type DesktopFailure =
  | ["browser_login" | "device_login", "persist_failed" | "invalid_response"]
  | ["github_login", "invalid_url"]
  | ["background_service", "stop_failed"]
  | ["service_install", "fallback_restore_failed"];

type Progress = {
  last_step?: "available" | "downloaded" | "prepared" | "unknown";
  retry?: "initial" | "stale_archive_retry";
  install_step?: InstallFailureStep;
};

const budget = createEventLimiter({ perFingerprintPerHour: 1, totalPerHour: 8 });

// The shared beforeSend hook isolates these exact stage/kind pairs from ambient
// user, request and diagnostic context. Never attach the error or its message.
export function reportDesktopFailure(failure: DesktopFailure | UpdateFailure, progress?: Progress): void {
  try {
    const [stage, kind] = failure;
    if (!isSentryActive() || !budget.admit(`${stage}:${kind}`)) return;
    const area = stage === "browser_login" || stage === "device_login" || stage === "github_login"
      || stage === "background_service" || stage === "service_install" ? "desktop" : "update";
    captureProblem("DAEX operation failed", {
      tags: { daex_isolated: `${area}_failure`, area, stage, failure_kind: kind, ...progress },
      fingerprint: [area, stage, kind],
    });
  } catch {
    // Telemetry must never change an install, login or rollback.
  }
}

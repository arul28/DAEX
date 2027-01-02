import { captureProblem, isSentryActive } from "../../shared/sentry/capture";
import { createEventLimiter } from "../../shared/sentry/guardrails";

type PersistenceFailure =
  | ["web_diff_save", "missing_descriptor" | "missing_project" | "timeout" | "outcome_unknown"]
  | ["web_file_save", "outcome_unknown"]
  | ["web_settings_write", "invalid_batch_item"]
  | ["web_project_create", "invalid_response" | "outcome_unknown"]
  | ["web_project_publish", "outcome_unknown"]
  | ["web_checkout", "invalid_response"]
  | ["web_machine_remove", "timeout"]
  | ["transcript_cache", "quota_exhausted" | "write_exhausted" | "clear_failed"]
  | ["scene_cache", "clear_failed"]
  | ["saved_chats_sync", "apply_failed"];

const limiter = createEventLimiter({ perFingerprintPerHour: 1, totalPerHour: 16 });

/** Only terminal client failures. Never pass a caught error, request or storage key. */
export function reportPersistenceFailure(...[stage, kind]: PersistenceFailure): void {
  try {
    if (!isSentryActive() || !limiter.admit(`${stage}:${kind}`)) return;
    captureProblem("DAEX operation failed", {
      tags: { daex_isolated: "renderer_failure", area: "renderer", stage, failure_kind: kind },
      fingerprint: ["renderer", stage, kind],
    });
  } catch {
    // Telemetry must never replace the original failure or interrupt recovery.
  }
}

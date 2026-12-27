import type { SentryMirrorEvent } from "./eventFilter";
import type { ScrubbableEvent } from "./scrub";

const syncFailures = [
  "pull_stalled_invalid_response", "upload_stalled_invalid_response",
  "pull_stalled_http_503", "upload_stalled_http_503",
  "pull_stalled_defect", "upload_stalled_defect", "cache_stalled_write",
] as const;

const hostFailures = [
  "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError",
  "sqlite", "resource", "module", "assertion", "migration", "unexpected",
] as const;

/** Each stage lists the only reasons a fixed-category capture may send. */
export const ISOLATED_FAILURES = {
  brain_failure: {
    chat_persist: [
      "invalid_state_backup_matches", "invalid_state_backup_unconfirmed",
      "invalid_target_backup_matches", "invalid_target_backup_unconfirmed",
      "write_defect_backup_matches", "write_defect_backup_unconfirmed",
    ],
    chat_dispatch: ["codex_defect", "claude_defect", "opencode_defect", "copilot_defect", "other_defect"],
    chat_launch: [
      "chat_fetch_defect", "chat_checkout_defect", "chat_agent_defect",
      "cli_fetch_defect", "cli_checkout_defect", "cli_agent_defect",
      "lane_fetch_defect", "lane_checkout_defect", "lane_agent_defect",
    ],
    settings_sync: syncFailures,
    vault_sync: syncFailures,
    passwords_sync: [
      "pull_stalled_invalid_response", "upload_stalled_invalid_response",
      "pull_stalled_defect", "upload_stalled_defect", "cache_stalled_io", "cache_stalled_lock",
    ],
    serve: hostFailures,
    sync_initialize: hostFailures,
    paired_rpc: hostFailures,
    command: hostFailures,
    file_request: hostFailures,
    host_apply: hostFailures,
    peer_apply: hostFailures,
    cloud_save: [
      "chat_payload", "session_payload", "capsule_payload", "pre_stop",
      "chat_bad_request", "chat_part_too_large", "session_bad_request", "capsule_bad_request", "pre_stop_defect",
    ],
    cloud_restore: [
      "capsule_corrupt", "kept_lane", "kept_chat", "kept_cleanup", "released_lane_missing",
      "kept_lane_defect", "kept_chat_defect", "kept_cleanup_defect",
      "kept_lane_bad_request", "kept_chat_bad_request", "kept_cleanup_bad_request",
    ],
    account_publish: [
      "snapshot_failed", "machine_key_unavailable", "session_unreadable", "directory_unavailable",
      "snapshot_stalled", "machine_key_stalled", "session_read_stalled", "directory_stalled_http_5xx",
      "setup_defect", "http_defect",
    ],
    lane_share_move: ["pack", "land", "pack_defect", "land_defect"],
    provider_registry: ["malformed"],
    proxy: ["restart_loop"],
    machine_wipe: ["marker_unwritable", "sign_out", "receipt_unsigned"],
  },
  child_failure: {
    child_exit: [
      "capture_crash_loop", "transcribe_unsupported_cpu", "transcribe_crash_loop",
      "simulator_signal", "simulator_nonzero", "cursor_signal", "cursor_nonzero",
      "droid_signal", "droid_nonzero", "pi_signal", "pi_nonzero",
    ],
  },
  update_failure: {
    download: ["permission"],
    verification: ["signature", "verification"],
    install: ["installer"],
    handoff: ["prepare_failed", "handoff_failed"],
    recovery: ["plan_failed", "invalid_manifest"],
    ownership: ["fix_failed"],
  },
  desktop_failure: {
    service_install: ["fallback_restore_failed"],
    browser_login: ["persist_failed", "invalid_response"],
    device_login: ["persist_failed", "invalid_response"],
    github_login: ["invalid_url"],
    background_service: ["stop_failed"],
  },
  renderer_failure: {
    web_diff_save: ["missing_descriptor", "missing_project", "timeout", "outcome_unknown"],
    web_file_save: ["outcome_unknown"],
    web_settings_write: ["invalid_batch_item"],
    web_project_create: ["invalid_response", "outcome_unknown"],
    web_project_publish: ["outcome_unknown"],
    web_checkout: ["invalid_response"],
    web_machine_remove: ["timeout"],
    transcript_cache: ["quota_exhausted", "write_exhausted", "clear_failed"],
    scene_cache: ["clear_failed"],
    saved_chats_sync: ["apply_failed"],
  },
} as const;

const areas = {
  brain_failure: "brain", child_failure: "brain", update_failure: "update",
  desktop_failure: "desktop", renderer_failure: "renderer",
} as const;

type FailureEvent = SentryMirrorEvent & {
  event_id?: string;
  timestamp?: number;
  dist?: string;
  environment?: string;
  platform?: string;
};

/**
 * Rebuild from the exact captureProblem contract, never from an ambient scope.
 * Renderer events cross IPC and pass this check again in main, so the marker
 * must survive serialization. An unrelated event sharing a prefix stays ordinary.
 */
export function isolatedFailureEvent(event: FailureEvent): (FailureEvent & ScrubbableEvent) | null {
  const source = event.tags;
  const marker = source?.daex_isolated;
  if (!source || typeof marker !== "string" || !Object.hasOwn(ISOLATED_FAILURES, marker)) return null;
  const key = marker as keyof typeof ISOLATED_FAILURES;
  const area = areas[key];
  const stages: Record<string, readonly string[]> = ISOLATED_FAILURES[key];
  const { stage, failure_kind: kind } = source;
  if (source.area !== area || typeof stage !== "string" || typeof kind !== "string"
      || !Object.hasOwn(stages, stage) || !stages[stage]?.includes(kind)) return null;
  const fp = event.fingerprint;
  if (fp?.length !== 3 || fp[0] !== area || fp[1] !== stage || fp[2] !== kind) return null;
  const title = key === "child_failure" ? "DAEX child process exited unexpectedly" : "DAEX operation failed";
  const problem = event.exception?.values?.at(-1);
  if (problem?.type !== "AdeProblem" || problem.value !== title || problem.mechanism?.handled === false) return null;

  const tags: Record<string, string> = { daex_isolated: marker, area, stage, failure_kind: kind };
  const keep = (name: string, allowed: readonly string[]) => {
    const value = source[name];
    if (typeof value === "string" && allowed.includes(value)) tags[name] = value;
  };
  keep("surface", ["desktop", "web", "brain"]);
  keep("process", ["main", "brain", "web-client"]);
  keep("release_channel", ["stable", "alpha", "beta", "development"]);
  keep("layer_applied", ["true", "false"]);
  if (typeof source.shell_version === "string" && /^\d+\.\d+\.\d+(?:-(?:alpha|beta)\.\d+)?$/.test(source.shell_version)) {
    tags.shell_version = source.shell_version;
  }
  if (key === "update_failure") {
    keep("last_step", ["available", "downloaded", "prepared", "unknown"]);
    keep("retry", ["initial", "stale_archive_retry"]);
  }
  if (key === "brain_failure" && stages[stage] === hostFailures) {
    keep("detail_code", [
      "EIO", "EMFILE", "ENFILE", "ENOMEM", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND",
      "ERR_DLOPEN_FAILED", "ERR_INTERNAL_ASSERTION", "ERR_ASSERTION", "db_integrity",
      "migration_incomplete", "migration_unknown_state", "SQLITE_ERROR", "SQLITE_CORRUPT",
      "SQLITE_IOERR", "SQLITE_NOTADB", "SQLITE_MISUSE", "SQLITE_CANTOPEN", "SQLITE_CONSTRAINT", "SQLITE_READONLY",
    ]);
  }
  if (key === "desktop_failure" && stage === "service_install") {
    keep("install_step", ["predecessor_exit", "replacement_pid", "replacement_responsive", "launchd_register",
      "entrypoint_too_old", "timeout", "command_error", "command_failed"]);
  }
  const { event_id, timestamp, release, dist, environment, platform } = event;
  return {
    event_id, timestamp, release, dist, environment, platform, level: "error", tags,
    fingerprint: [area, stage, kind],
    exception: { values: [{ type: "AdeProblem", value: title, mechanism: { type: "ade", handled: true } }] },
  };
}

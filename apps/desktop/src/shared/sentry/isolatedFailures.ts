import type { SentryMirrorEvent } from "./eventFilter";
import type { ScrubbableEvent } from "./scrub";

const syncFailures = [
  "pull_stalled_invalid_response", "upload_stalled_invalid_response",
  "pull_stalled_http_503", "upload_stalled_http_503",
  "pull_stalled_defect", "upload_stalled_defect", "cache_stalled_write",
] as const;

const brainStartupSteps = ["preflight", "runtime_imports", "services", "rpc", "binding", "sync", "finalize"] as const;
export type BrainStartupStep = (typeof brainStartupSteps)[number];
export const BRAIN_STARTUP_PACKAGES = ["ws", "zod", "node-pty", "koffi", "chokidar"] as const;

const accountCauses = ["domain_unavailable", "project_registration", "connection", "brain_reply", "other"] as const;
const machineVaultReadCauses = ["vault_scope_refused", "policy_denied", "runtime_fault"] as const;
export type AccountFailureCause = (typeof accountCauses)[number] | (typeof machineVaultReadCauses)[number];

const snapshotFailures = ["sqlite_busy", "sqlite_other", "permission", "io", "other"] as const;
export type SnapshotFailure = (typeof snapshotFailures)[number];

const autoSaveStageOps = ["remove", "add", "exclude", "restore"] as const;
export type AutoSaveStageOp = (typeof autoSaveStageOps)[number];

const autoSaveStageCauses = [
  "timeout", "worktree_missing", "index_lock", "disk_full", "permission",
  "missing_path", "filter_failed", "line_ending", "invalid_path", "unindexable_file", "other",
] as const;
export type AutoSaveStageCause = (typeof autoSaveStageCauses)[number];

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
    cloud_memory_guard: ["chat_process_killed"],
    cloud_idle_sleep: ["signed_out", "no_access", "unreadable", "provider", "still_running", "preparation"],
    provider_registry: ["malformed"],
    proxy: ["restart_loop"],
    machine_wipe: ["marker_unwritable", "sign_out", "receipt_unsigned"],
  },
  child_failure: {
    child_exit: [
      "capture_crash_loop", "transcribe_unsupported_cpu", "transcribe_crash_loop",
      "simulator_signal", "simulator_nonzero", "cursor_signal", "cursor_nonzero",
      "droid_signal", "droid_nonzero", "pi_signal", "pi_nonzero",
      "pty_signal", "pty_nonzero", "pty_clean_exit",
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
    crsqlite: ["extension_missing", "load_failed", "probe_failed"],
    crr: ["conversion_failed", "trigger_repair_failed", "trigger_drop_failed", "trigger_disable_failed",
      "integrity_failed", "integrity_incomplete"],
    auto_save: ["checkout", "index", "status", "stage", "inspect", "write_tree", "commit", "local_ref", "snapshot"],
    auto_save_sync: ["list_remote", "invalid_ref", "fetch", "compare", "join", "record", "history", "push"],
    project_move: ["activity", "journal", "prepare", "copy", "git", "data", "verify", "switch", "unknown",
      "reopen_original", "reopen_destination", "recover", "recover_record", "recover_cleanup"],
    account_settings: ["list", "deletedKeys", "get", "set", "remove", "sync"],
    account_vault: ["list", "get", "set", "remove", "sync", "pendingKeys", "setWhere"],
    scene_save: ["attach_proof", "store_still", "file_still"],
    cloud_machine: ["sleep", "wake", "resize", "backup", "delete", "update", "sign-in", "remove_account_row"],
    cloud_work: ["check", "push", "push_all"],
    cloud_lane: ["start_free", "delete_chats", "delete_ended_chats", "read_instance", "read_backups", "check_live"],
    cloud_account: ["chat_cancel", "call"],
    project_publish: ["outcome_unknown", "unexpected"],
    service_install: ["fallback_restore_failed"],
    browser_login: ["persist_failed", "invalid_response"],
    device_login: ["persist_failed", "invalid_response"],
    github_login: ["invalid_url"],
    background_service: ["stop_failed"],
    copilot_model_discovery: ["protocol_mismatch", "init_rpc_missing", "models_rpc_missing", "init_retries_exhausted"],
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

export const ACCOUNT_CALL_OPERATIONS: readonly string[] = [
  "account", "upstreamHome", "upstreamIssue", "upstreamJoin", "upstreamGithub", "upstreamGithubConnect",
  "upstreamGithubSignIn", "upstreamGithubDisconnect", "upstreamStart", "verifyHome", "verifySaveRepo", "verifyStart", "verifyRun",
  "verifyCancel", "verifyFeedback", "verifyDeleteRule", "signIns", "automations", "automationRuns",
  "cto", "botCopy", "botShelf", "limits", "saveLimits", "accountSecrets", "accountLanes", "modelFavorites",
  "spendTotals", "changeModelFavorites", "savedSession", "gitSummary", "mentionSnapshot", "linearQuery",
  "jiraSearch", "jiraIssue", "macView", "botLaunchStart", "botLaunchStatus", "activeLaunches", "cancelLaunch",
  "scoutTexts", "setUpScoutTexts", "turnOffScoutTexts",
];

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

// The brain monitor's existing warning has no marker. Match the complete
// captureProblem call so a crash or a different machine report stays ordinary.
function isolatedPressureWarning(event: FailureEvent): (FailureEvent & ScrubbableEvent) | null {
  const fp = event.fingerprint;
  if (event.level !== "warning" || fp?.length !== 3 || fp[0] !== "machine" || fp[1] !== "resource_pressure") return null;
  const os = fp[2];
  if (os !== "darwin" && os !== "linux" && os !== "win32") return null;
  const values = event.exception?.values;
  const problem = values?.length === 1 ? values[0] : undefined;
  if (problem?.type !== "AdeProblem" || problem.value !== "Repeated critical memory pressure"
    || problem.mechanism?.type !== "ade" || problem.mechanism.handled !== true) return null;
  const signal = event.tags?.["pressure.signal"];
  const ram = event.tags?.["pressure.ram_gb"];
  if (signal !== "os" && signal !== "available" && signal !== "swap") return null;
  if (typeof ram !== "string" || !["le_8", "9_16", "17_32", "33_64", "gt_64"].includes(ram)) return null;

  const { event_id, timestamp, release, dist, environment, platform } = event;
  return {
    event_id, timestamp, release, dist, environment, platform, level: "warning",
    fingerprint: ["machine", "resource_pressure", os],
    tags: { "pressure.signal": signal, "pressure.ram_gb": ram },
    exception: { values: [{ type: "AdeProblem", value: problem.value, mechanism: { type: "ade", handled: true } }] },
  };
}

/**
 * Rebuild from the exact captureProblem contract, never from an ambient scope.
 * Renderer events cross IPC and pass this check again in main, so the marker
 * must survive serialization. An unrelated event sharing a prefix stays ordinary.
 */
export function isolatedFailureEvent(event: FailureEvent): (FailureEvent & ScrubbableEvent) | null {
  const source = event.tags;
  const marker = source?.daex_isolated;
  if (marker === undefined) return isolatedPressureWarning(event);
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
  if (key === "brain_failure" && stage === "account_publish" && kind === "snapshot_stalled") {
    keep("snapshot_failure", snapshotFailures);
  }
  if (key === "brain_failure" && stages[stage] === hostFailures) {
    keep("detail_code", [
      "EIO", "EMFILE", "ENFILE", "ENOMEM", "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND",
      "ERR_DLOPEN_FAILED", "ERR_INTERNAL_ASSERTION", "ERR_ASSERTION", "db_integrity",
      "migration_incomplete", "migration_unknown_state", "SQLITE_ERROR", "SQLITE_CORRUPT",
      "SQLITE_IOERR", "SQLITE_NOTADB", "SQLITE_MISUSE", "SQLITE_CANTOPEN", "SQLITE_CONSTRAINT", "SQLITE_READONLY",
    ]);
    if (stage === "serve" && kind === "module" && event.level === "fatal"
        && ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED"].includes(tags.detail_code)) {
      keep("startup_step", brainStartupSteps);
      keep("module_target", [...BRAIN_STARTUP_PACKAGES, "other_package", "relative_file", "absolute_file", "native", "unknown"]);
    }
  }
  if (key === "desktop_failure" && stage === "service_install") {
    keep("install_step", ["predecessor_exit", "replacement_pid", "replacement_responsive", "launchd_register",
      "entrypoint_too_old", "timeout", "command_error", "command_failed"]);
  }
  if (key === "desktop_failure" && (stage === "crsqlite" || stage === "crr")) {
    keep("outcome", ["sync_disabled", "table_degraded", "trigger_left"]);
  }
  if (key === "desktop_failure" && [
    "auto_save", "auto_save_sync", "project_move", "account_settings", "account_vault", "scene_save",
    "cloud_machine", "cloud_work", "cloud_lane", "cloud_account", "project_publish",
  ].includes(stage)) {
    keep("reason", ["EACCES", "EPERM", "EIO", "ENOENT", "EROFS", "ENOSPC", "EMFILE", "ENOMEM", "sqlite",
      "defect", "bad_response", "http_500", "http_501", "http_502", "http_503", "http_504",
      "server_error", "exit", "invalid_tally", "unexpected"]);
    keep("outcome", ["failed", "saved_local", "unavailable", "not_filed", "account_row_left", "chats_left",
      "unknown", "moved", "interrupted", "blocked"]);
    if (stage === "auto_save" || stage === "auto_save_sync") {
      keep("trigger", ["turn_end", "turn_error", "periodic_10m"]);
      keep("retry", ["initial", "after_wait"]);
      if (stage === "auto_save" && kind === "stage") {
        keep("stage_op", autoSaveStageOps);
        keep("stage_cause", autoSaveStageCauses);
      }
    }
    if (stage === "account_settings" || stage === "account_vault") {
      keep("route", ["project", "machine"]);
      keep("runtime_mode", ["primary", "isolated", "app_fallback"]);
      keep("cause", accountCauses);
      if (stage === "account_vault" && kind === "get" && tags.route === "machine") {
        keep("cause", machineVaultReadCauses);
      }
    }
    if (stage === "cloud_account") {
      keep("operation", ACCOUNT_CALL_OPERATIONS);
    }
  }
  const { event_id, timestamp, release, dist, environment, platform } = event;
  // Main admits forwarded renderer events again, including the separate fatal budget.
  const level = event.level && ["fatal", "error", "warning", "info", "log", "debug"].includes(event.level)
    ? event.level : "error";
  return {
    event_id, timestamp, release, dist, environment, platform, level, tags,
    fingerprint: [area, stage, kind],
    exception: { values: [{ type: "AdeProblem", value: title, mechanism: { type: "ade", handled: true } }] },
  };
}

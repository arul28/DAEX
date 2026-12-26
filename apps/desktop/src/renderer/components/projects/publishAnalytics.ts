import type {
  ProductAnalyticsPropertyValue,
  PublishCredentialSource,
  PublishFailureKind,
  PublishStorageKind,
  PublishTrigger,
} from "../../../shared/types/productAnalytics";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * 60_000;

/** Normalizes GitHub status auth source into the closed publish credential_source enum. */
export function normalizePublishCredentialSource(
  source: string | null | undefined,
): PublishCredentialSource {
  switch ((source ?? "").trim().toLowerCase()) {
    case "account_app":
    case "app":
      return "account_app";
    case "gh":
    case "account_gh":
      return "gh";
    case "pat":
    case "environment":
      return "pat";
    default:
      return "none";
  }
}

/** Classifies a publish error code/message into the closed publish failure_kind enum. */
export function classifyPublishFailureKind(
  code: string | null | undefined,
  message?: string | null,
): PublishFailureKind {
  const normalizedCode = (code ?? "").trim().toLowerCase();
  const normalizedMsg = (message ?? "").trim().toLowerCase();
  if (
    normalizedCode === "github_app_repo_create_needs_approval"
    || normalizedCode === "github_app_cannot_create_repo"
  ) {
    return "needs_approval";
  }
  if (
    normalizedCode === "repo_name_taken"
    || normalizedCode === "remote_already_exists"
    || normalizedCode === "destination_not_empty"
    || normalizedCode === "publish_conflict"
    || normalizedCode === "state_conflict"
    || normalizedMsg.includes("already exists")
    || normalizedMsg.includes("conflict")
  ) {
    return "conflict";
  }
  if (
    normalizedCode === "rate_limited"
    || normalizedCode === "hosted_storage_quota_exceeded"
    || normalizedCode === "hosted_daily_limit"
    || normalizedMsg.includes("rate limit")
    || normalizedMsg.includes("too large")
    || normalizedMsg.includes("quota")
  ) {
    return "limit";
  }
  if (
    normalizedCode === "github_not_connected"
    || normalizedCode === "unauthorized"
    || normalizedCode === "forbidden"
    || normalizedMsg.includes("sign in")
    || normalizedMsg.includes("permission")
  ) {
    return "auth";
  }
  if (
    normalizedCode === "cancelled"
    || normalizedCode === "declined"
    || normalizedCode === "aborted"
  ) {
    return "cancelled";
  }
  if (
    normalizedCode === "network"
    || normalizedCode === "timeout"
    || normalizedMsg.includes("network")
    || normalizedMsg.includes("fetch")
    || normalizedMsg.includes("timeout")
    || normalizedMsg.includes("offline")
  ) {
    return "network";
  }
  return "other";
}

/** Emits publish_started / publish_completed / publish_failed on ade_feature_used. */
export function capturePublishToGithub(args: {
  stage: "started" | "completed" | "failed";
  storageKind: PublishStorageKind;
  credentialSource: PublishCredentialSource;
  trigger: PublishTrigger;
  failureKind?: PublishFailureKind;
}): void {
  const action = args.stage === "started"
    ? "publish_started"
    : args.stage === "completed"
      ? "publish_completed"
      : "publish_failed";
  const properties: Record<string, ProductAnalyticsPropertyValue> = {
    feature: "projects",
    action,
    outcome: args.stage,
    source: "renderer_route",
    storage_kind: args.storageKind,
    credential_source: args.credentialSource,
    trigger: args.trigger,
    ...(args.stage === "failed" && args.failureKind ? { failure_kind: args.failureKind } : {}),
  };
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties,
    dedupeKey: `publish:${action}:${args.storageKind}:${args.trigger}:${args.failureKind ?? ""}`,
    minimumIntervalMs: MINUTE_MS,
  }).catch(() => undefined);
}

/** Emits approaching-limit signal when an in-chat publish card warns about Artifacts storage. Never file names/paths. */
export function captureAutoSaveApproachingLimit(trigger: PublishTrigger): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: {
      feature: "artifacts",
      action: "auto_save_approaching_limit",
      outcome: "shown",
      mode: "automatic",
      source: "renderer_route",
      trigger,
    },
    dedupeKey: `artifacts:approaching_limit:${trigger}`,
    minimumIntervalMs: HOUR_MS,
  }).catch(() => undefined);
}

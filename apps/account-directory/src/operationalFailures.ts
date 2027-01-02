import { captureIsolatedWarning } from "../../worker-common/src/isolatedWarning";
import { cloudflareTransientKind } from "../../worker-common/src/cloudflareTransient";
import { CloudProviderError } from "./cloud/provider";
import { admitThrottledReport, logCloud } from "./cloud/store";

type Storage = "backup" | "chat" | "proof" | "session" | "capsule";
type Mail = "account" | "owner" | "invite";
type Issue = "cloud.storage_access_failed" | "scheduled_task_failed" | "scheduled_transient" | "cloud.email_delivery_failed" | "cloud.chat_message_wake_failed";

type OperationalFailure =
  | "device.oauth_unconfigured"
  | "device.exchange_failed"
  | "device.exchange_invalid"
  | "device.approval_check_failed"
  | "device.approved_grant_incomplete"
  | "device.ticket_failed"
  | "cloud.launch_ticket_unconfigured"
  | "github_app.refresh_unreadable"
  | "github_app.refresh_unpersisted"
  | "github_app.refresh_client_failed"
  | "github_app.refresh_service_unavailable"
  | "github_app.grant_save_failed"
  | "account.self_delete_unconfigured"
  | "account.self_delete_failed"
  | "cloud.sign_in_mirror_write_failed"
  | "cloud.sign_in_mirror_delete_failed"
  | "music.sign_failed"
  | "model_registry.refresh_stalled";

export type RevylStep = "workspace" | "build_lookup" | "install_async" | "install_sync_fallback" | "install_poll"
  | "source_upload" | "app_version" | "app_upload" | "app_register" | "storekit_upload" | "storekit_complete" | "device_proxy" | "install_status";
type ProviderIssue = "cloud.provider_bad_response" | "cloud.stripe_webhook_verification_failed" | "cloud.stripe_webhook_not_configured"
  | `cloud.phone_revyl_${"install" | "upload" | "proxy"}_failed`;
type ProviderMeta =
  | { provider: "agent37"; step: CloudProviderError["operation"]; surface: "provider_call" | "wake_url_check"; code: "bad_response" }
  | { provider: "stripe"; step: "configuration" | "verify_signature"; code: "missing_secret" | "signature_mismatch" }
  | { provider: "revyl"; step: RevylStep; code: "upstream_5xx" | "invalid_response" | "missing_download" | "poll_exhausted" | "timeout" };

type ProviderDetail =
  | { status: number; outcome: "returned_502"; retryable: false }
  | { status: 400; distinctSeconds: 5; windowSeconds: number }
  | { status: 503 }
  | { status: number; failures: 5; windowMinutes: 10 }
  | { outcome: "terminal" };

function warn(
  issue: OperationalFailure | Issue | ProviderIssue, tags: Record<string, string>,
  { key = issue, providerDetail }: { key?: string; providerDetail?: ProviderDetail } = {},
): void {
  try {
    if (!admitThrottledReport(key)) return;
    captureIsolatedWarning(issue, { worker: "ade-account-directory", ...tags },
      providerDetail && { extra: providerDetail, keepTitle: true });
  } catch {
    // Reporting must never change a response, retry, or cron check-in.
  }
}

/** One warning per category per isolate per hour. */
export function reportOperationalFailure(category: OperationalFailure): void {
  warn(category, { area: "account-directory" });
}

export function reportProviderFailure(
  issue: ProviderIssue, meta: ProviderMeta, area: "cloud" | "cloud-phone" | "cloud-builds", detail: ProviderDetail,
): void {
  // Preserve the configuration-only log and log every occurrence before throttling.
  try {
    logCloud(issue, issue === "cloud.stripe_webhook_not_configured" ? {} : { ...meta, ...detail });
  } catch { /* A broken log must not affect the provider response or warning. */ }
  warn(issue, {
    area, provider: meta.provider, failure_code: meta.code,
    ...(meta.step ? { failure_step: meta.step } : {}),
    ...(meta.provider === "agent37" ? { surface: meta.surface } : {}),
  }, { providerDetail: detail });
}

/** Only closed codes reach this boundary. In particular the request path itself can name a chat or machine. */
function report(issue: Issue, component: string, code: string, context: { operation: string; stage: string; outcome: string; retry?: string; platform?: string }): void {
  const key = [issue, component, code, context.stage, context.retry, issue === "scheduled_transient" ? "cron" : context.operation].join(":");
  warn(issue, { area: issue.startsWith("scheduled") ? "scheduled" : "cloud", component, failure_code: code, ...context }, { key });
}

export function storageAccessFailed(storage: Storage, code: "missing" | "unreadable" | "unavailable"): void {
  report("cloud.storage_access_failed", storage, code, { operation: "access", stage: code === "missing" ? "read" : code === "unreadable" ? "open" : "storage", outcome: "unavailable" });
}

/** A concurrent replace or delete can legitimately sweep the object between D1 and R2. */
export async function checkMissingObject(storage: Storage, stillCommitted: () => Promise<boolean>): Promise<void> {
  try {
    if (await stillCommitted()) storageAccessFailed(storage, "missing");
  } catch {
    // Inconclusive. Keep the original log and response.
  }
}

// Count affected minutes, not the number of jobs that failed during one D1 reset.
// Never write outage counters to the database that just rejected the task.
const recentTicks = new Map<string, number[]>();

/** task is one of the literal settle names in index.ts. No exception text or name goes to the SDK. */
export function scheduledTaskFailed(task: string, error: unknown, scheduledTime: number): void {
  const transient = cloudflareTransientKind(error)
    ?? (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : null);
  if (!transient) return report("scheduled_task_failed", task, failureCode(error), {
    operation: task, stage: "scheduled", outcome: "rejected", retry: "settled",
  });
  if (transient === "durable-object-code-updated" || transient === "d1-code-updated") return;
  const minute = Math.floor(scheduledTime / 60_000);
  const ticks = recentTicks.get(transient) ?? [];
  if (ticks.includes(minute)) return;
  const recent = [...ticks, minute].sort((a, b) => a - b).slice(-3);
  recentTicks.set(transient, recent);
  if (recent.length === 3 && recent[2]! - recent[0]! <= 4) report("scheduled_transient", "cron", transient, {
    operation: task, stage: "scheduled", outcome: "repeated", retry: "three_ticks",
  });
}

function failureCode(error: unknown): string {
  if (error instanceof CloudProviderError) {
    switch (error.code) {
      case "try_again": case "timeout": case "network": case "bad_response": case "mac_busy":
      case "rate_limited": case "template_unset": case "invalid_api_key": case "wake_failed": return error.code;
    }
    return error.status >= 500 ? "provider_5xx" : "provider_refused";
  }
  if (error instanceof Error && error.message.startsWith("D1_ERROR:")) return "database";
  if (error instanceof TypeError) return "type_error";
  if (error instanceof SyntaxError) return "syntax_error";
  if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) return "timeout";
  return "unexpected";
}

export type WakeStage = "note_use" | "check_status" | "wake" | "drain";

export function chatWakeFailed(operation: "message" | "remote_wake", stage: WakeStage, platform: "mac" | "linux", error: unknown) {
  const code = cloudflareTransientKind(error) ?? failureCode(error);
  const context = { operation, stage, platform, outcome: "queued", retry: "no_automatic_retry" };
  // Mac start failures already have their own Issues. A disappearing computer or a changed plan
  // can also invalidate a wake after enqueue. Keep the log in all of these cases.
  const covered = platform === "mac" && stage === "wake" && (code === "mac_busy" || code === "template_unset");
  const refused = error instanceof CloudProviderError && (error.status === 404 || error.status === 402
    || error.code === "instance_suspended" || (error.status === 409 && code === "try_again"));
  if (!covered && !refused) report("cloud.chat_message_wake_failed", platform, code, context);
  return { ...context, code };
}

export type DeliveryFailure = "address_unavailable" | "unreachable" | "auth_refused" | "refused" | "rate_limited" | "provider";

const retryFailures = new Map<string, number[]>();

export function emailDeliveryFailed(target: Mail, code: DeliveryFailure, retry: boolean): void {
  if (retry) {
    const key = [target, code].join(":");
    const now = Date.now();
    const recent = [...(retryFailures.get(key) ?? []), now].slice(-3);
    retryFailures.set(key, recent);
    if (recent.length < 3 || now - recent[0]! > 3 * 60 * 60_000) return;
  }
  report("cloud.email_delivery_failed", target, code, {
    operation: target, stage: code === "address_unavailable" ? "clerk_lookup" : "resend_send",
    outcome: "failed", retry: retry ? "caller_managed" : "no_automatic_retry",
  });
}

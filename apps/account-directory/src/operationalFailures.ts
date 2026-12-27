import * as Sentry from "@sentry/cloudflare";
import { cloudflareTransientKind } from "../../worker-common/src/cloudflareTransient";
import { CloudProviderError } from "./cloud/provider";
import { admitThrottledReport } from "./cloud/store";

type Storage = "backup" | "chat" | "proof" | "session" | "capsule";
type Mail = "account" | "owner" | "invite";
type Issue = "cloud.storage_access_failed" | "scheduled_task_failed" | "scheduled_transient" | "cloud.email_delivery_failed" | "cloud.chat_message_wake_failed";

let lastMessage = "";

/** Only closed codes reach this boundary. In particular the request path itself can name a chat or machine. */
function report(issue: Issue, component: string, code: string, context: { operation: string; stage: string; outcome: string; retry?: string; platform?: string }): void {
  try {
    const key = [issue, component, code, context.stage, context.retry, issue === "scheduled_transient" ? "cron" : context.operation].join(":");
    if (!admitThrottledReport(key)) return;
    // SDK Dedupe compares consecutive messages before scope processors, ignoring tags and elapsed time.
    // Give it two bounded forms, then send only the fixed title and explicitly allowed event fields.
    lastMessage = lastMessage === key ? key + ":repeat" : key;
    Sentry.withScope(scope => {
      scope.addEventProcessor(({ event_id, timestamp, platform, release, dist, environment }, hint) => {
        // The SDK adds attachments as separate envelope items, outside the event.
        hint.attachments = [];
        return {
          event_id, timestamp, platform, release, dist, environment,
          message: issue, level: "warning", fingerprint: [issue],
          tags: { worker: "ade-account-directory", area: issue.startsWith("scheduled") ? "scheduled" : "cloud", component, failure_code: code, ...context },
        };
      });
      Sentry.captureMessage(lastMessage, "warning");
    });
  } catch {
    // Reporting must never change a response, retry, or cron check-in.
  }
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

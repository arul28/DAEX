import * as Sentry from "@sentry/cloudflare";

type Operation = "account_purge" | "cloud_event_wake" | "hook_forward" | "linear_agent" | "github";
type Stage = "list" | "cleanup" | "cron" | "deliver" | "configure" | "sign" | "open_token" | "acknowledge";
type Reason = "unconfigured" | "access_refused" | "invalid_response" | "invalid_request" | "transport"
  | "unavailable" | "database" | "signature_refused" | "unreadable" | "invalid_config" | "rejected" | "exception";
type Retry = "next_tick" | "exhausted" | "none" | "held";
const lastReport = new Map<string, number>();
const bursts = new Map<string, number[]>();
let lastMessage = "";

/** Closed arguments only. A webhook path, request header or SDK breadcrumb can identify a delivery. */
export function deliveryFailed(operation: Operation, stage: Stage, reason: Reason, retry: Retry, sustained = false): void {
  try {
    const now = Date.now();
    const key = [operation, stage, reason, retry].join(":");
    if (sustained) {
      const recent = [...(bursts.get(key) ?? []), now].slice(-3);
      bursts.set(key, recent);
      if (recent.length < 3 || now - recent[0]! > (retry === "held" || retry === "next_tick" ? 90 : 10) * 60_000) return;
    }
    if (now - (lastReport.get(key) ?? -Infinity) < 3_600_000) return;
    lastReport.set(key, now);
    const issue = "webhook_relay." + operation + "_failed";
    // Dedupe runs before the scope processor and ignores tags and elapsed time.
    lastMessage = lastMessage === key ? key + ":repeat" : key;
    Sentry.withScope(scope => {
      scope.addEventProcessor(({ event_id, timestamp, platform, release, dist, environment }, hint) => {
        // The SDK adds attachments as separate envelope items, outside the event.
        hint.attachments = [];
        return {
          event_id, timestamp, platform, release, dist, environment, message: issue, level: "warning", fingerprint: [issue],
          tags: { worker: "ade-github-webhook-relay", operation, stage, reason, retry, outcome: sustained ? "repeated" : "failed" },
        };
      });
      Sentry.captureMessage(lastMessage, "warning");
    });
  } catch {
    // No effect on the original response, retries or cleanup.
  }
}

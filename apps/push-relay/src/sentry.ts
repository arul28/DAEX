import { captureMessage, isEnabled, withScope, type CloudflareOptions } from "@sentry/cloudflare";
import { workerSentryOptions, type SentryEnv } from "../../worker-common/src/sentry";
import type { AttentionAuthConfigurationStatus } from "./attentionAuth";

export const sentryOptions = (env: SentryEnv): CloudflareOptions => workerSentryOptions(env, {
  worker: "ade-push-relay",
  // About 750K requests a day. 5M spans a month on the free plan is about 167K a day, so sample at 0.1%.
  tracesSampleRate: 0.001,
  // This Worker calls no other Worker. No trace headers on any outbound call (APNs, Clerk, ...).
  tracePropagationTargets: [],
});

const failures = {
  daily_budget_exceeded: ["spend_guard", "http_429", "next_utc_day"],
  account_auth_not_configured: ["authentication", "http_503", "after_configuration"],
  directory_auth_not_configured: ["authentication", "http_503", "after_configuration"],
  verifier_unavailable: ["authentication", "http_503", "client_retry"],
  storage_unavailable: ["storage", "http_503", "retry_after"],
  vault_not_configured: ["vault", "http_503", "after_configuration"],
  vault_unreadable: ["vault", "value_unreadable", "none"],
  apns_not_configured: ["apns", "unavailable", "after_configuration"],
  apns_signing_failed: ["apns", "not_sent", "after_configuration"],
  apns_provider_rejected: ["apns", "rejected", "after_configuration"],
  apns_unavailable: ["apns", "not_delivered", "no_inline_retry"],
} as const;
type Failure = keyof typeof failures;
type Reason = Failure | AttentionAuthConfigurationStatus["errors"][number] | "no_issuer" | "invalid_envelope" | "open_failed"
  | "InvalidProviderToken" | "MissingProviderToken" | "ExpiredProviderToken" | "TooManyProviderTokenUpdates"
  | "timeout" | "network_error" | "upstream_5xx" | "d1-overloaded" | "d1-account-overloaded" | "d1_transient";
type Operation = "daily_budget" | "attention_publish" | "legacy_publish" | "account" | "directory"
  | "vault_access" | "open_value" | "attention_alert" | "live_activity" | "custom_notify";

const lastReport = new Map<Failure, number>();
const outageBuckets = new Map<string, number[]>();

// A whole fan-out, or a single burst of retries, counts only once per 30 seconds.
function sustained(key: string, now: number): boolean {
  const bucket = Math.floor(now / 30_000);
  const recent = (outageBuckets.get(key) ?? []).filter((at) => at > bucket - 20);
  if (!recent.includes(bucket)) recent.push(bucket);
  outageBuckets.set(key, recent.slice(-5));
  return recent.length >= 5;
}

/** Fixed categories only. Request paths and APNs fetch breadcrumbs can contain device tokens. */
export function reportRelayFailure(code: Failure, operation: Operation, reason: Reason = code): void {
  try {
    if (!isEnabled()) return;
    const now = Date.now();
    const last = lastReport.get(code);
    if (last !== undefined && (code === "daily_budget_exceeded"
      ? Math.floor(last / 86_400_000) === Math.floor(now / 86_400_000)
      : now - last < 60 * 60_000)) return;
    if ((code === "storage_unavailable" || code === "verifier_unavailable" || code === "apns_unavailable")
      && !sustained(`${code}:${operation}`, now)) return;
    lastReport.set(code, now);
    const [stage, outcome, retry] = failures[code];
    withScope((scope) => {
      scope.addEventProcessor((event) => {
        delete event.request;
        delete event.transaction;
        delete event.breadcrumbs;
        return event;
      });
      captureMessage(`push_relay.${code}`, {
        level: "warning", fingerprint: ["push-relay", code], tags: { stage, operation, reason, outcome, retry },
      });
    });
  } catch { /* A telemetry failure cannot affect delivery, auth or the original response. */ }
}

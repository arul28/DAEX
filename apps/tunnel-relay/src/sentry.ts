import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions } from "@sentry/cloudflare";
import { workerSentryOptions, type SentryEnv } from "../../worker-common/src/sentry";

// Covers the Worker and its TunnelDurableObject.
export const sentryOptions = (env: SentryEnv): CloudflareOptions => workerSentryOptions(env, {
  worker: "ade-tunnel-relay",
  // Every tunnel frame runs webSocketMessage: never start a span for one, so
  // the hot path pays no tracing cost at all (not just a dropped send).
  tracesSampler: (context) => (context.name === "webSocketMessage" ? 0 : 0.01),
  // The brain and the phone talk over the tunnel, not HTTP, and this Worker calls
  // no other Worker. No trace headers on any outbound call.
  tracePropagationTargets: [],
});

const lastReport = new Map<string, number>();
let guestFailures: number[] = [];
let lastMessage = "";

/** Never attach the socket, request path or scope breadcrumbs to a membership or admission issue. */
export function tunnelFailure(reason: "guest_unconfigured" | "refused" | "unavailable" | "exception" | "storage_failed" | "queue_failed", step?: "join" | "leave"): void {
  try {
    const now = Date.now();
    const guest = reason === "guest_unconfigured";
    if (guest) {
      // Guest admission is optional. One unauthenticated probe cannot establish an outage.
      guestFailures = [...guestFailures, now].slice(-3);
      if (guestFailures.length < 3 || now - guestFailures[0]! > 600_000) return;
    }
    const key = [reason, step].join(":");
    if (now - (lastReport.get(key) ?? -Infinity) < 3_600_000) return;
    lastReport.set(key, now);
    const issue = guest ? "tunnel_relay.guest_admission_failed" : "tunnel_relay.mcp_account_sync_failed";
    lastMessage = lastMessage === key ? key + ":repeat" : key;
    Sentry.withScope(scope => {
      scope.addEventProcessor(({ event_id, timestamp, platform, release, dist, environment }, hint) => {
        // The SDK adds attachments as separate envelope items, outside the event.
        hint.attachments = [];
        return {
          event_id, timestamp, platform, release, dist, environment, message: issue, level: "warning", fingerprint: [issue],
          tags: { worker: "ade-tunnel-relay", operation: guest ? "guest" : "membership", stage: guest ? "admission" : step ?? "sync",
            reason, outcome: guest ? "unavailable" : "unsettled", retry: guest || reason === "queue_failed" ? "none" : "retry_pending" },
        };
      });
      Sentry.captureMessage(lastMessage, "warning");
    });
  } catch {
    // Never interfere with admission or an alarm retry.
  }
}

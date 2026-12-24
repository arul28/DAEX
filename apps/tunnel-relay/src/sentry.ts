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

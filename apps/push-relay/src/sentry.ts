import type { CloudflareOptions } from "@sentry/cloudflare";
import { workerSentryOptions, type SentryEnv } from "../../worker-common/src/sentry";

export const sentryOptions = (env: SentryEnv): CloudflareOptions => workerSentryOptions(env, {
  worker: "ade-push-relay",
  // About 750K requests a day. 5M spans a month on the free plan is about 167K a day, so sample at 0.1%.
  tracesSampleRate: 0.001,
  // This Worker calls no other Worker. No trace headers on any outbound call (APNs, Clerk, ...).
  tracePropagationTargets: [],
});

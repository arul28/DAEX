import type { CloudflareOptions } from "@sentry/cloudflare";
import { workerSentryOptions, type SentryEnv } from "../../worker-common/src/sentry";

// Covers the Worker and its RepoEventsDurableObject.
export const sentryOptions = (env: SentryEnv): CloudflareOptions => workerSentryOptions(env, {
  worker: "ade-github-webhook-relay",
  tracesSampleRate: 0.01,
  // This Worker calls no other Worker. No trace headers on GitHub or Linear calls.
  tracePropagationTargets: [],
});

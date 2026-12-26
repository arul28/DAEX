import type { CloudflareOptions } from "@sentry/cloudflare";
import { workerSentryOptions, type SentryEnv } from "../../worker-common/src/sentry";

// The one Worker this one calls (ACTIVITY_RELAY). Trace headers go only there.
const PUSH_RELAY_HOST = "ade-push-relay.arulsharma1028.workers.dev";

export const sentryOptions = (env: SentryEnv): CloudflareOptions => workerSentryOptions(env, {
  worker: "ade-account-directory",
  tracesSampleRate: 0.01,
  tracePropagationTargets: [PUSH_RELAY_HOST],
});

import { consoleLoggingIntegration, type CloudflareOptions } from "@sentry/cloudflare";
import { waitUntil } from "cloudflare:workers";
import { workerSentryOptions, type SentryEnv } from "../../worker-common/src/sentry";
import { safeWorkerLog } from "../../worker-common/src/sentryLogs";
import type { OwnerAlertEnv } from "./cloud/blocks";
import { sentryFetch } from "./cloud/sentryFull";

// The one Worker this one calls (ACTIVITY_RELAY). Trace headers go only there.
const PUSH_RELAY_HOST = "ade-push-relay.arulsharma1028.workers.dev";

const WORKER = "ade-account-directory";

export const sentryOptions = (env: SentryEnv & OwnerAlertEnv): CloudflareOptions => ({
  ...workerSentryOptions(env, {
    worker: WORKER,
    tracesSampleRate: 0.01,
    tracePropagationTargets: [PUSH_RELAY_HOST],
  }),
  // Added to the SDK's defaults. Every structured console line becomes a Sentry
  // Log, cut down to its event name and safe fields by `safeWorkerLog`.
  integrations: [consoleLoggingIntegration({ levels: ["log", "warn", "error"] })],
  transportOptions: { fetch: sentryFetch(env, waitUntil) },
  beforeSendLog: (log) => safeWorkerLog(log, WORKER),
});

import type { CloudflareOptions } from "@sentry/cloudflare";
import { admitEvent, scrubBreadcrumb, scrubEvent, scrubSpan, titleMessageEvent, workerSentryEnabled } from "./sentryScrub";

// Sentry for every Worker. The DSN is public (wrangler.jsonc vars). SENTRY_RELEASE
// is injected by the deploy workflow. Nothing a Worker sends may carry request or
// delivery bodies, query strings, cookies, IP addresses, tokens or machine keys:
// the options below stop the SDK collecting them, and `sentryScrub.ts` removes the rest.

export type SentryEnv = {
  SENTRY_DSN?: string;
  SENTRY_RELEASE?: string;
  SENTRY_ENVIRONMENT?: string;
};

/** What differs between Workers: the name, the span sampling, and which hosts get trace headers. */
export type WorkerSentryConfig = {
  worker: string;
  tracePropagationTargets: string[];
} & Pick<CloudflareOptions, "tracesSampleRate" | "tracesSampler">;

export function workerSentryOptions(env: SentryEnv, { worker, ...tracing }: WorkerSentryConfig): CloudflareOptions {
  // Who sends at all: `workerSentryEnabled` (sentryScrub.ts).
  const environment = env.SENTRY_ENVIRONMENT?.trim() || "development";
  return {
    ...tracing,
    dsn: env.SENTRY_DSN,
    release: env.SENTRY_RELEASE,
    dist: `worker-${worker}`,
    environment,
    enabled: workerSentryEnabled(environment, env.SENTRY_RELEASE),
    initialScope: { tags: { worker } },
    ignoreErrors: ["AbortError", "The operation was aborted", "Network connection lost"],
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { allow: ["user-agent", "content-type", "content-length", "accept", "cf-ray"] },
        response: false,
      },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    // `urlQueryParams: false` already keeps the query out of `request.url`,
    // `url.full` and `url.query` (checked in @sentry/core 11.7). A query can hold
    // an OAuth code and state (the GitHub App callback), so a `query_string` that
    // any later SDK path fills is dropped here too; `scrubString` only strips a
    // query that follows a path.
    beforeSend: (event) => {
      if (event.request) delete event.request.query_string;
      return admitEvent(event) ? titleMessageEvent(scrubEvent(event)) : null;
    },
    beforeSendSpan: (span) => scrubSpan(span),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  };
}

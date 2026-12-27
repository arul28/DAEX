import { sendOwnerAlert, type OwnerAlertEnv } from "./blocks";

const WEEK_MS = 7 * 24 * 60 * 60_000;
const LOOK_EVERY_MS = 60 * 60_000;
let lookedAt = 0;

/**
 * Whether Sentry's answer says the plan's errors are used up. The header is
 * `retry:categories:scope:reason`, comma separated; no category means all.
 * A burst limit has another reason and is not this.
 */
export function sentryErrorsUsedUp(rateLimits: string | null | undefined): boolean {
  return (rateLimits ?? "").split(",").some((limit) => {
    const [, categories = "", , reason = ""] = limit.trim().split(":");
    return reason.endsWith("usage_exceeded") && (!categories || categories.split(";").includes("error"));
  });
}

/** One email a week while it lasts. Sentry can't tell us itself: it is what stopped. */
export function sendSentryFullAlert(env: OwnerAlertEnv, now: number): Promise<void> {
  return sendOwnerAlert(env, {
    key: `sentry_full:${Math.floor(now / WEEK_MS)}`,
    kind: "sentry_full",
    userId: null,
    subject: "Sentry is full: DAEX crash reports have stopped",
    reason: [
      "Sentry has used up this month's error allowance. Until it resets, new crashes and errors from every DAEX app are thrown away.",
      "",
      "What used it up: https://ade-app.sentry.io/stats/",
      "Reset date and limit: https://ade-app.sentry.io/settings/billing/overview/",
    ].join("\n"),
  }, now);
}

/**
 * `fetch` for the SDK's own sends: reads Sentry's answer and emails the owner
 * when it is full. The SDK's `afterSendEvent` can't do it: its Cloudflare
 * transport queues each send and gives that hook an empty answer.
 */
export function sentryFetch(env: OwnerAlertEnv, waitUntil: (work: Promise<unknown>) => void): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const now = Date.now();
    if (sentryErrorsUsedUp(response.headers.get("x-sentry-rate-limits")) && now - lookedAt >= LOOK_EVERY_MS) {
      lookedAt = now;
      waitUntil(sendSentryFullAlert(env, now));
    }
    return response;
  };
}

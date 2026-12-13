import { captureError } from "../../../shared/sentry/capture";

/** Failed reads this session, by poll: the open cards read every 12 s, so Sentry gets the 1st, 10th, 100th… of each, not every one. */
const pollFailures = new Map<CloudPollKind, number>();
export type CloudPollKind = "computer_status" | "phone_status";

/**
 * One failed open-card read, aggregated for Sentry: the first failure of the
 * session, then each power of ten, with the count so far. The card itself
 * says the read failed (or keeps its last answer).
 */
export function reportCloudPollFailure(kind: CloudPollKind, error: unknown): void {
  const count = (pollFailures.get(kind) ?? 0) + 1;
  pollFailures.set(kind, count);
  if (count !== 10 ** Math.round(Math.log10(count))) return;
  captureError(error, {
    tags: { area: "ade-cloud", step: kind },
    extra: { failuresThisSession: count },
    fingerprint: ["ade-cloud", "open-card-read", kind],
    level: "warning",
    handled: true,
  });
}

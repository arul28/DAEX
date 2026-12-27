import * as Sentry from "@sentry/cloudflare";
import { admitThrottledReport } from "./cloud/store";

type OperationalFailure =
  | "device.oauth_unconfigured"
  | "device.exchange_failed"
  | "device.exchange_invalid"
  | "device.approval_check_failed"
  | "device.approved_grant_incomplete"
  | "device.ticket_failed"
  | "cloud.launch_ticket_unconfigured"
  | "github_app.refresh_unreadable"
  | "github_app.refresh_unpersisted"
  | "github_app.refresh_client_failed"
  | "github_app.refresh_service_unavailable"
  | "github_app.grant_save_failed"
  | "account.self_delete_unconfigured"
  | "account.self_delete_failed"
  | "cloud.sign_in_mirror_write_failed"
  | "cloud.sign_in_mirror_delete_failed"
  | "music.sign_failed"
  | "model_registry.refresh_stalled";

let lastSdkMessage = "";

/** Once per category per isolate per hour. The SDK can add a request path,
 * breadcrumbs and scope data even to a static message. Keep only deployment
 * metadata and the fixed category on this event, leaving other captures alone. */
export function reportOperationalFailure(category: OperationalFailure): void {
  try {
    if (!admitThrottledReport(category)) return;
    // SDK Dedupe compares consecutive messages before scope processors and
    // ignores elapsed time. Alternate only the input, keeping the title below fixed.
    lastSdkMessage = lastSdkMessage === category ? `${category}:repeat` : category;
    Sentry.captureMessage(lastSdkMessage, (scope) => scope.addEventProcessor((event, hint) => {
      hint.attachments = [];
      return {
        event_id: event.event_id,
        timestamp: event.timestamp,
        environment: event.environment,
        release: event.release,
        dist: event.dist,
        message: category,
        level: "warning",
        fingerprint: [category],
        tags: { worker: "ade-account-directory", area: "account-directory" },
      };
    }));
  } catch {
    // A reporting failure must never change a response or interrupt cleanup.
  }
}

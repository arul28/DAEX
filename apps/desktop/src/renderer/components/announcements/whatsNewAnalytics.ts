import type { WhatsNewPageAnalyticsId, WhatsNewTrigger } from "../../../shared/types/productAnalytics";

/** How a page's reading ended: its button, another page, the window closed, or the app went away with it open. */
export type WhatsNewPageEnd = "completed" | "moved_on" | "dismissed" | "abandoned";

/** A page flipped past faster than this was not read, and is not counted. */
const READ_FROM_MS = 1_000;

/**
 * One "What's new" page read, sent when the person leaves it. True when it
 * counted: the window then never sends that page again, so paging through the
 * whole catalogue from Help and back stays within the minute's budget. Never
 * the account, project or what the page showed.
 */
export function trackWhatsNewPageViewed({ pageId, trigger, durationMs, end }: {
  pageId: WhatsNewPageAnalyticsId;
  trigger: WhatsNewTrigger;
  durationMs: number;
  end: WhatsNewPageEnd;
}): boolean {
  // Its button was pressed, however fast: that counts.
  if (durationMs < READ_FROM_MS && end !== "completed") return false;
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: {
      feature: "whats_new",
      action: "whats_new_page_viewed",
      outcome: end,
      mode: trigger === "whats_new_after_update" || trigger === "whats_new_in_project" ? "automatic" : "manual",
      source: "renderer_route",
      page_id: pageId,
      trigger,
      duration_ms: Math.round(durationMs),
    },
  }).catch(() => undefined);
  return true;
}

type CloudAdsEvent =
  | { action: "ads_notice_shown"; outcome: "starts_on" }
  | { action: "ads_question_shown"; outcome: "ask_first" }
  | { action: "ads_answered"; outcome: "granted" | "declined" };

const shownThisSession = new Set<string>();

/**
 * DAEX Cloud ads reach (feature `cloud_ads`): the first ads notice or question shown under a reply, once per
 * app session each, and every answer. Only the action and outcome; never the country, chat or account.
 */
export function captureCloudAds(event: CloudAdsEvent): void {
  if (event.action !== "ads_answered") {
    if (shownThisSession.has(event.action)) return;
    shownThisSession.add(event.action);
  }
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "cloud_ads", action: event.action, outcome: event.outcome },
    projectId: null,
  }).catch(() => undefined);
}

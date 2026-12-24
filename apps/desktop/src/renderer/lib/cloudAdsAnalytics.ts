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
  const once = event.action !== "ads_answered";
  if (once && shownThisSession.has(event.action)) return;
  // Held while the capture is in flight, and given back unless it was taken (analytics off, say),
  // so a later showing with analytics on still counts.
  if (once) shownThisSession.add(event.action);
  const capture = window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "cloud_ads", action: event.action, outcome: event.outcome },
    projectId: null,
  });
  if (!capture) {
    if (once) shownThisSession.delete(event.action);
    return;
  }
  void capture.then(
    (result) => {
      if (once && !result?.accepted && result?.reason !== "duplicate") shownThisSession.delete(event.action);
    },
    () => {
      if (once) shownThisSession.delete(event.action);
    },
  );
}

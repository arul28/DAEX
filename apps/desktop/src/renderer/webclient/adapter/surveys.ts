import { accountSurveys } from "../../../shared/surveyPolicy";
import type { BrowserAccountClient } from "../account/client";
import type { ProductSurveyBridge } from "../../../shared/types/productSurveys";
import { webAnalyticsAllowed } from "../preConnectAnalytics";

const sessions = new WeakMap<BrowserAccountClient, ProductSurveyBridge>();

export function webSurveys(client: BrowserAccountClient): ProductSurveyBridge {
  const existing = sessions.get(client);
  if (existing) return existing;
  const bridge = accountSurveys({
    owner: () => client.getSnapshot().userId ?? null,
    enabled: () => webAnalyticsAllowed(),
    post: (path, input) => client.projectRequest(path, input),
  });
  sessions.set(client, bridge);
  return bridge;
}

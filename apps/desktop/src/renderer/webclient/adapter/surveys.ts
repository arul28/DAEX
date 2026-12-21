import { accountSurveys } from "../../../shared/surveyPolicy";
import type { BrowserAccountClient } from "../account/client";
import type { ProductSurveyBridge } from "../../../shared/types/productSurveys";

const sessions = new WeakMap<BrowserAccountClient, ProductSurveyBridge>();

export function webSurveys(client: BrowserAccountClient): ProductSurveyBridge {
  const existing = sessions.get(client);
  if (existing) return existing;
  const bridge = accountSurveys({
    owner: () => client.getSnapshot().userId ?? null,
    enabled: () => {
      try { return window.localStorage.getItem("ade:web-product-analytics-enabled") !== "false"; }
      catch { return false; }
    },
    post: (path, input) => client.projectRequest(path, input),
  });
  sessions.set(client, bridge);
  return bridge;
}

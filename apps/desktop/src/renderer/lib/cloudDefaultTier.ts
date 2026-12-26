import type { CloudSizeId } from "../../shared/cloudTiers";
import { rootAppStoreApi } from "../state/appStore";

/** Stepping through the sizes counts once, at the size it ends on. */
const COUNT_AFTER_MS = 2_000;
let counting: { from: CloudSizeId; timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * The person picks the size new DAEX Cloud lanes start on (Settings › DAEX
 * Cloud › Sizes, or any size picker outside batch work): save it and
 * count the pick. A value synced from another computer goes through the
 * store's setter alone, so a pick is counted once, where it was made.
 */
export function pickCloudDefaultTier(tier: CloudSizeId): void {
  const from = counting?.from ?? rootAppStoreApi.getState().cloudDefaultTier;
  rootAppStoreApi.getState().setCloudDefaultTier(tier);
  if (counting) clearTimeout(counting.timer);
  counting = {
    from,
    timer: setTimeout(() => {
      counting = null;
      const after = rootAppStoreApi.getState().cloudDefaultTier;
      if (after === from) return;
      void window.ade?.analytics?.capture({
        event: "ade_feature_used",
        properties: { feature: "connections", action: "cloud_default_size", outcome: `size_${after}` },
        projectId: null,
      }).catch(() => undefined);
    }, COUNT_AFTER_MS),
  };
}

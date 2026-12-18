import {
  APP_BANNER_ANALYTICS_IDS,
  APP_BANNER_ANALYTICS_TONES,
  type AppBannerAnalyticsAction,
  type AppBannerAnalyticsId,
  type AppBannerAnalyticsTone,
} from "../../shared/types/productAnalytics";

const APP_BANNER_ID_SET: ReadonlySet<string> = new Set(APP_BANNER_ANALYTICS_IDS);
const APP_BANNER_TONE_SET: ReadonlySet<string> = new Set(APP_BANNER_ANALYTICS_TONES);

/** One impression per banner family per hour backstop on top of session dedupe. */
const BANNER_SHOWN_DEDUPE_INTERVAL_MS = 60 * 60_000;
/** Short backstop to absorb accidental double-clicks/dismisses. */
const BANNER_INTERACTION_DEDUPE_INTERVAL_MS = 5_000;

export type AppBannerAnalyticsInput = {
  id: string;
  tone?: AppBannerAnalyticsTone | string | null;
};

/** Session-scoped set of sanitized banner ids whose impression was already sent. */
const shownBannerIds = new Set<AppBannerAnalyticsId>();

/**
 * Maps any runtime banner id to a closed allowlisted family slug so dynamic
 * suffixes (repository names, project paths, move ids, tip ids) can never
 * leave the machine.
 */
export function sanitizeAppBannerId(id: string | null | undefined): AppBannerAnalyticsId {
  if (typeof id !== "string") return "other";
  const normalized = id.trim().toLowerCase();
  if (!normalized) return "other";
  if (APP_BANNER_ID_SET.has(normalized)) {
    return normalized as AppBannerAnalyticsId;
  }
  if (normalized.startsWith("project-move-old-copy:")) return "project-move-old-copy";
  if (normalized.startsWith("feature-tip-")) return "feature-tip";
  if (normalized.startsWith("suggestion-")) return "suggestion";
  return "other";
}

export function sanitizeAppBannerTone(tone: string | null | undefined): AppBannerAnalyticsTone {
  if (typeof tone !== "string") return "neutral";
  const normalized = tone.trim().toLowerCase();
  return APP_BANNER_TONE_SET.has(normalized)
    ? (normalized as AppBannerAnalyticsTone)
    : "neutral";
}

const BANNER_ACTION_CONFIG: Record<
  AppBannerAnalyticsAction,
  {
    action: "banner_shown" | "banner_clicked" | "banner_dismissed";
    outcome: "shown" | "completed" | "dismissed";
    mode: "automatic" | "manual";
    minimumIntervalMs: number;
  }
> = {
  shown: {
    action: "banner_shown",
    outcome: "shown",
    mode: "automatic",
    minimumIntervalMs: BANNER_SHOWN_DEDUPE_INTERVAL_MS,
  },
  clicked: {
    action: "banner_clicked",
    outcome: "completed",
    mode: "manual",
    minimumIntervalMs: BANNER_INTERACTION_DEDUPE_INTERVAL_MS,
  },
  dismissed: {
    action: "banner_dismissed",
    outcome: "dismissed",
    mode: "manual",
    minimumIntervalMs: BANNER_INTERACTION_DEDUPE_INTERVAL_MS,
  },
};

function captureBannerEvent(
  banner: AppBannerAnalyticsInput,
  bannerAction: AppBannerAnalyticsAction,
): boolean {
  if (typeof window === "undefined") return false;
  const capture = window.ade?.analytics?.capture;
  if (!capture) return false;

  const bannerId = sanitizeAppBannerId(banner?.id);
  const bannerTone = sanitizeAppBannerTone(banner?.tone);

  if (bannerAction === "shown") {
    if (shownBannerIds.has(bannerId)) return false;
    shownBannerIds.add(bannerId);
  }

  const { action, outcome, mode, minimumIntervalMs } = BANNER_ACTION_CONFIG[bannerAction];

  const releaseShownMarker = () => {
    if (bannerAction === "shown") shownBannerIds.delete(bannerId);
  };

  try {
    const result = capture({
      event: "ade_feature_used",
      properties: {
        feature: "app_banner",
        action,
        outcome,
        mode,
        source: "renderer_route",
        banner_id: bannerId,
        banner_action: bannerAction,
        banner_tone: bannerTone,
      },
      dedupeKey: `app_banner:${bannerAction}:${bannerId}`,
      minimumIntervalMs,
    });
    if (result && typeof result === "object" && "accepted" in result && (result as { accepted?: unknown }).accepted === false) {
      releaseShownMarker();
      return false;
    }
    if (result && typeof (result as Promise<unknown>).then === "function") {
      void (result as Promise<unknown>).then(
        (resolved) => {
          if (resolved && typeof resolved === "object" && "accepted" in resolved && (resolved as { accepted?: unknown }).accepted === false) {
            releaseShownMarker();
          }
        },
        () => {
          releaseShownMarker();
        },
      );
    }
    return true;
  } catch {
    // Analytics must never interfere with banner rendering or actions.
    releaseShownMarker();
    return false;
  }
}

/** Records a banner impression once per sanitized `banner_id` per session. */
export function trackAppBannerShown(banner: AppBannerAnalyticsInput): boolean {
  return captureBannerEvent(banner, "shown");
}

/** Records a user click on an app banner action. */
export function trackAppBannerClicked(banner: AppBannerAnalyticsInput): boolean {
  return captureBannerEvent(banner, "clicked");
}

/** Records a user dismissal of an app banner. */
export function trackAppBannerDismissed(banner: AppBannerAnalyticsInput): boolean {
  return captureBannerEvent(banner, "dismissed");
}

/** Resets session-scoped impression deduplication. Intended for unit tests only. */
export function resetAppBannerAnalyticsForTests(): void {
  shownBannerIds.clear();
}

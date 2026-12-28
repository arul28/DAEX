/** Warn only about saved provider keys with a reported end date. */
import { lazy, Suspense } from "react";
import type { NavigateFunction } from "react-router-dom";
import { useAdeCloudEnabled, useCloudSignInEnd } from "../../../../state/cloudAccess";
import { APP_BANNER_PRIORITY, useAppBanner } from "../../../ui/notice";
import { adeCloudSettingsSearch } from "../../SettingsMachineScope";
import { adeCloudEndNoticeWords } from "./adeCloudEndNotice";

// Only loaded when a key expiry notice actually shows, keeping the full
// provider logo + model registry graph out of the initial workspace shell.
const LazyProviderLogo = lazy(() =>
  import("../../../shared/ProviderLogos").then((m) => ({ default: m.ProviderLogo })),
);

export function CloudSignInEndNotice({ navigate }: { navigate: NavigateFunction }): null {
  const cloudOn = useAdeCloudEnabled();
  const end = useCloudSignInEnd();
  const words = cloudOn && end?.kind === "key" ? adeCloudEndNoticeWords(end, Date.now()) : null;
  useAppBanner(
    words && end?.kind === "key"
      ? {
          id: "ade-cloud-pass-end",
          tone: "warning",
          // The notice is about the provider: its logo, as for any integration's notice.
          icon: (
            <Suspense fallback={null}>
              <LazyProviderLogo family={end.provider} size={13} />
            </Suspense>
          ),
          title: words.title,
          detail: words.detail,
          actions: [{ label: words.action, variant: "primary", onClick: () => navigate(`/settings${adeCloudSettingsSearch({ provider: end.provider })}`) }],
          dismiss: { key: "ade-cloud-pass-end", fingerprint: end.fingerprint },
        }
      : null,
    { priority: APP_BANNER_PRIORITY.integration },
  );
  return null;
}

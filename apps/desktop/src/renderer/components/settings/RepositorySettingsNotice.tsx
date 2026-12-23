import { useEffect, useState } from "react";
import { useBannerDismissals } from "../../lib/bannerDismiss";
import { Banner } from "../ui/notice";
import { repositorySettingsNotice } from "../../../shared/repositorySettings";
import type { OpenProjectBinding, RepositorySettingsIgnored } from "../../../shared/types";

/** Says which settings of the repository's own `local.yaml` the copy at `pin` does not use. Nothing in every other project. */
export function RepositorySettingsNotice({ pin }: { pin: OpenProjectBinding | null }) {
  const [ignored, setIgnored] = useState<RepositorySettingsIgnored | null>(null);
  const dismissals = useBannerDismissals();
  const pinKey = pin?.key ?? null;

  useEffect(() => {
    /** The last read that counts; none after this one is gone. */
    let current = 0;
    setIgnored(null);
    const projectConfig = window.ade?.projectConfig;
    if (!projectConfig?.get || !pin) return;
    const load = () => {
      const read = (current += 1);
      projectConfig
        .get(pin)
        .then((snapshot) => {
          if (read === current) setIgnored(snapshot.repositorySettings ?? null);
        })
        .catch(() => {
          // The sections below show their own load failure; this notice is extra.
        });
    };
    load();
    // A pull, or a save on this page, can change what is left to say. The web client gets no such event: it reads when the page opens.
    const unsubscribe = window.ade.project?.onStateEvent?.(load, pin);
    return () => {
      current = -1;
      unsubscribe?.();
    };
    // Keyed on the pin's key: a rebuilt pin for the same machine is no reason to reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey]);

  if (!ignored || !pinKey) return null;
  // Closed until the repository's file holds another setting DAEX does not use.
  const dismiss = { key: `repository-settings:${pinKey}`, fingerprint: [...ignored.ignored].sort().join("|") };
  if (dismissals.isDismissed(dismiss.key, dismiss.fingerprint)) return null;
  return (
    <Banner
      layout="inline"
      onDurableDismiss={({ key, fingerprint }) => dismissals.dismiss(key, fingerprint)}
      model={{ id: "repository-settings", tone: "info", ...repositorySettingsNotice(ignored), dismiss }}
    />
  );
}

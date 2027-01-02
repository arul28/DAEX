import { useState } from "react";
import { CreditCard, GithubLogo } from "@phosphor-icons/react";
import type { CloudAccountState } from "../../../../shared/adeCloud";
import { cloudPricingOf } from "../../../../shared/cloudAdPriceWords";
import { BRAND } from "../../../../shared/brand";
import { ipcErrorMessage } from "../../../lib/format";
import { connectGithubForCloud } from "../../../lib/githubConnect";
import { useGithubAccountApp } from "../../../lib/useGithubAccountApp";
import { setCloudFreeModelsConsent } from "../../../state/cloudAccountStore";
import { showToast } from "../../app/toast/toastStore";
import { askAdeFreeModelsConsent } from "../../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { SettingsToggle } from "../primitives/SettingsControls";
import { DaexRoundMark } from "../../shared/ProviderLogos";
import { CloudFreeGithubHold, freeModelsLockHold, useCloudFreeUnlock } from "./CloudFreeGithubNotice";
import type { NoticeAction } from "../../ui/notice";

/**
 * DAEX Free Models' own card, in the page's last region: free models in the
 * model picker, paid for by the ads their chats show. Not the Ads switch in
 * the hero, which sets the price of cloud computers: this one says so, so the
 * two never read as one switch twice. Off stops the models on every device;
 * on opens the consent sheet. Account level, no pin; shows only to an account
 * the server sends `freeModels`. The page reads its account from the machines
 * read, so `onChanged` reads it again after either answer.
 */
export function CloudFreeModelsCard({ account, onChanged }: { account: CloudAccountState; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const { busy: cardBusy, addCard } = useCloudFreeUnlock({ purpose: "free-models", onUnlocked: onChanged });
  const { connecting } = useGithubAccountApp();
  const freeModels = account.freeModels;
  // Where the models can't be had there is nothing to turn on, so no switch and no sheet.
  if (!freeModels || (!freeModels.available && freeModels.reason === "country")) return null;
  const on = freeModels.consent === "granted";
  const lockedHold = freeModels.locked ? freeModelsLockHold(freeModels.locked) : null;
  const lockActions: NoticeAction[] = [];
  if (lockedHold) {
    if (lockedHold.reason === "no_github") {
      lockActions.push({
        label: connecting ? "Finish on GitHub…" : "Connect GitHub",
        variant: "primary",
        icon: <GithubLogo />,
        onClick: () => connectGithubForCloud("cloud_dashboard", { waitingToast: true }),
      });
    } else if (lockedHold.reason === "used" || lockedHold.reason === "too_new") {
      lockActions.push({
        label: connecting ? "Finish on GitHub…" : "Switch GitHub account",
        variant: lockedHold.reason === "used" ? "primary" : "secondary",
        icon: <GithubLogo />,
        onClick: () => connectGithubForCloud("cloud_dashboard", { pickAccount: true, waitingToast: true }),
      });
    }
    if (lockedHold.canUnlockWithCard) {
      lockActions.push({
        label: "Add a card (no charge)",
        variant: lockActions.length === 0 ? "primary" : "secondary",
        icon: <CreditCard />,
        busy: cardBusy,
        onClick: () => void addCard(),
      });
    }
    if (lockedHold.reason === "checking") {
      lockActions.push({ label: "Check again", variant: "secondary", onClick: onChanged });
    }
  }
  const flip = (enabled: boolean) => {
    setBusy(true);
    void (enabled ? askAdeFreeModelsConsent() : setCloudFreeModelsConsent("declined"))
      .then(() => onChanged())
      .catch((error: unknown) => showToast({ tone: "error", title: `Couldn't change ${BRAND.NAME} Free Models`, message: ipcErrorMessage(error) || "Try again in a moment." }))
      .finally(() => setBusy(false));
  };
  return (
    <section className="kit-card adecd-card" aria-label={`${BRAND.NAME} Free Models`}>
      <header className="kit-card-head">
        <DaexRoundMark size={14} />
        {BRAND.NAME} Free Models
        <span className="adecd-grow" />
        <SettingsToggle checked={on} disabled={busy} label={`${BRAND.NAME} Free Models`} onChange={flip} />
      </header>
      <div className="kit-card-body">
        {lockedHold ? (
          <CloudFreeGithubHold
            hold={lockedHold}
            purpose="free-models"
            style={{ marginBottom: 12 }}
            actions={lockActions}
          />
        ) : null}
        <p className="adecd-freemodels-line">
          {on
            ? "On. Free models show in the model picker, on any computer and any plan. Turning this off stops them on every device."
            : "Off. When on, free models show in the model picker, on any computer and any plan."}
        </p>
        <p className="adecd-freemodels-line" data-quiet="">
          {cloudPricingOf(account)
            ? "They are free because each chat that uses one shows ads, also with ads off above. The Ads switch sets the price of cloud computers only."
            : "They are free because each chat that uses one shows ads."}
        </p>
      </div>
    </section>
  );
}

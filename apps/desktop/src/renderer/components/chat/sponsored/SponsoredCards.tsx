import { useRef, useState } from "react";
import { ArrowUpRight, CheckCircle, Coins, Eye, Megaphone, ShareNetwork, ShieldWarning, X } from "@phosphor-icons/react";
import type { CloudAccountState, CloudSponsoredAd, CloudSponsoredConsent, CloudSponsoredFormat } from "../../../../shared/adeCloud";
import { BRAND } from "../../../../shared/brand";
import { CLOUD_ADS_WORDS, cloudAdsFineLine, cloudAdsSaysOn, cloudAdsSentence, type CloudAdsView } from "../../../../shared/cloudAdPriceWords";
import { openExternalUrl } from "../../../lib/openExternal";
import { cloudAccountGeneration, setCloudSponsoredConsent } from "../../../state/cloudAccountStore";
import { Button } from "../../ui/Button";
import { confirmDialog } from "../../ui/dialog";
import { keepCloudAds, setCloudAdsOn, showCloudAdsAnswerFailure } from "./cloudAdsAnswer";
import type { SponsoredGravityPlace } from "./SponsoredGravityCard";
import { firedImpressionIds, inFlightImpressionIds, useSponsoredView } from "./sponsoredView";
import { SponsoredWhyButton, type SponsoredWhyContext } from "./SponsoredWhyModal";

export { firedImpressionIds, inFlightImpressionIds };

export const GRAVITY_PLACE: Record<Exclude<CloudSponsoredFormat, "inline">, SponsoredGravityPlace> = {
  below_reply: "below_response",
  above_prompt: "bottom_page",
};

/** Where each format shows, as the one-time question says it. */
const FORMAT_PLACE: Record<CloudSponsoredFormat, string> = {
  below_reply: "one sponsored card under a finished reply",
  above_prompt: "one sponsored card above the prompt box after a finished reply",
  inline: "one sponsored line at the end of a finished reply",
};

/** What Gravity gets, as the question, the notice and Settings say it. */
const SPONSORED_SENDS =
  `To pick them, ${BRAND.NAME} sends Gravity, our ad partner, your last message and the reply (or the agent's search), your IP address, your device type and a hashed copy of your account email. Sponsored cards are for people 18 or older.`;

/**
 * Turns sponsored cards on, from the question or Settings. When the server
 * says a yes needs a second confirm (`confirmYes`: the person opted out in the
 * US, or their browser's Global Privacy Control did), it asks once more first.
 */
export async function turnOnSponsoredCards(confirmYes: boolean): Promise<void> {
  // The yes belongs to the account signed in when it was asked, not one signed in while the confirm was open.
  const since = cloudAccountGeneration();
  if (confirmYes) {
    const ok = await confirmDialog({
      title: "Turn on sponsored cards?",
      message: `${SPONSORED_SENDS} You can turn them off any time in Settings\u00a0›\u00a0${BRAND.NAME}\u00a0Cloud.`,
      confirmLabel: "Turn on",
      cancelLabel: "Keep them off",
      icon: <Megaphone size={18} weight="duotone" />,
    });
    if (!ok) return;
  }
  await setCloudSponsoredConsent("granted", confirmYes, since);
}

export function SponsoredConsentCard({ smallNeedsCards, confirmYes, format, notice, onDismiss }: {
  smallNeedsCards: boolean;
  confirmYes: boolean;
  format: CloudSponsoredFormat;
  notice: boolean;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const answer = (consent: CloudSponsoredConsent) => {
    setBusy(true);
    void (consent === "granted" ? turnOnSponsoredCards(confirmYes) : setCloudSponsoredConsent(consent))
      .catch((error: unknown) => showCloudAdsAnswerFailure(error, "Couldn't save your answer"))
      .finally(() => setBusy(false));
  };
  let title = "Free cloud chats are ad-supported";
  if (notice) title = "Sponsored cards are on";
  else if (smallNeedsCards) title = "Keep Small computers free";

  let lead = `Sponsored cards help keep ${BRAND.CLOUD_NAME} free.`;
  if (smallNeedsCards) {
    lead = notice ? "They keep your Small cloud computers free." : `Sponsored cards pay for Small computers on ${BRAND.CLOUD_NAME} Free.`;
  }
  const no = notice ? "Turn off" : "No thanks";
  return (
    <section className="ade-sponsored ade-sponsored--consent" aria-label={`Sponsored cards on ${BRAND.CLOUD_NAME} Free`}>
      <span className="ade-sponsored-consent-icon" aria-hidden><Megaphone size={16} weight="duotone" /></span>
      <div className="ade-sponsored-consent-body">
        <p className="ade-sponsored-title">{title}</p>
        <p className="ade-sponsored-lead">{lead}</p>
        <ul className="ade-sponsored-facts">
          <li><Eye size={14} aria-hidden /><span>You'll see {FORMAT_PLACE[format]}, and an agent may suggest a sponsored tool.</span></li>
          <li>
            <Coins size={14} aria-hidden />
            <span>
              {smallNeedsCards ? `${notice ? "Turn them off" : "Say no"} and Small computers use your credits, half a credit for each hour awake. ` : null}
              You can change this any time in {`Settings\u00a0›\u00a0${BRAND.NAME}\u00a0Cloud`}.
            </span>
          </li>
          <li data-fine=""><ShareNetwork size={14} aria-hidden /><span>{SPONSORED_SENDS}</span></li>
        </ul>
        <div className="ade-sponsored-actions">
          {notice ? (
            <Button size="sm" casing="sentence" variant="primary" disabled={busy} onClick={onDismiss}>
              Got it
            </Button>
          ) : (
            <Button size="sm" casing="sentence" variant="outline" disabled={busy} onClick={() => answer("granted")}>
              Show sponsored cards
            </Button>
          )}
          <Button size="sm" casing="sentence" variant="outline" disabled={busy} onClick={() => answer("declined")}>
            {smallNeedsCards ? `${no}, use my credits` : no}
          </Button>
          <button type="button" className="ade-sponsored-link" onClick={() => openExternalUrl("https://daex.dev/privacy#sponsored")}>
            How it works
            <ArrowUpRight size={11} weight="bold" aria-hidden />
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * Pricing v3's ads notice, once per account under the first finished reply in
 * a chat that ads can show in.
 */
export function CloudAdsNoticeCard({ view, account }: { view: CloudAdsView; account: Pick<CloudAccountState, "sponsored" | "sponsoredCards"> }) {
  const [busy, setBusy] = useState(false);
  const startsOn = view.startsOn;
  const saysOn = cloudAdsSaysOn(view);
  const run = (answer: () => Promise<void>) => {
    setBusy(true);
    void answer()
      .catch((error: unknown) => showCloudAdsAnswerFailure(error, "Couldn't save your answer"))
      .finally(() => setBusy(false));
  };
  return (
    <section className="ade-sponsored ade-sponsored--consent" aria-label={`Ads in ${BRAND.CLOUD_NAME}`}>
      <span className="ade-sponsored-consent-icon" aria-hidden><Megaphone size={16} weight="duotone" /></span>
      <div className="ade-sponsored-consent-body">
        <p className="ade-sponsored-title">{cloudAdsSentence(view, saysOn ? "on" : "ask")}</p>
        <ul className="ade-sponsored-facts">
          <li><Eye size={14} aria-hidden /><span>{cloudAdsFineLine(account)}</span></li>
          <li data-fine=""><ShareNetwork size={14} aria-hidden /><span>{CLOUD_ADS_WORDS.sends}</span></li>
        </ul>
        <div className="ade-sponsored-actions">
          {startsOn ? (
            <>
              <Button size="sm" casing="sentence" variant="primary" disabled={busy} onClick={() => run(() => keepCloudAds(account))}>
                {saysOn ? CLOUD_ADS_WORDS.keep : CLOUD_ADS_WORDS.turnOn}
              </Button>
              <Button size="sm" casing="sentence" variant="outline" disabled={busy} onClick={() => run(() => setCloudAdsOn(false, account))}>
                {CLOUD_ADS_WORDS.turnOff}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" casing="sentence" variant="outline" disabled={busy} onClick={() => run(() => setCloudAdsOn(true, account))}>
                {CLOUD_ADS_WORDS.turnOn}
              </Button>
              <Button size="sm" casing="sentence" variant="outline" disabled={busy} onClick={() => run(() => setCloudAdsOn(false, account))}>
                {CLOUD_ADS_WORDS.noThanks}
              </Button>
            </>
          )}
          <button type="button" className="ade-sponsored-link" onClick={() => openExternalUrl("https://daex.dev/privacy#sponsored")}>
            {CLOUD_ADS_WORDS.howItWorks}
            <ArrowUpRight size={11} weight="bold" aria-hidden />
          </button>
        </div>
      </div>
    </section>
  );
}

export type SponsoredCardProps = { ad: CloudSponsoredAd; test: boolean; onHide: () => void; whyContext?: SponsoredWhyContext };

const sponsoredLabel = (test: boolean, ad: CloudSponsoredAd) => (test || ad.test ? "Sponsored · test" : "Sponsored");

function SponsoredHide({ onHide, label }: { onHide: () => void; label: string }) {
  return (
    <button type="button" className="ade-sponsored-hide" aria-label={label} title="Hide" onClick={onHide}>
      <X size={12} weight="bold" />
    </button>
  );
}

/** One linked sentence at the end of the reply: the ad's text, marked Sponsored. */
export function SponsoredInlineLine({ ad, test, onHide, whyContext }: SponsoredCardProps) {
  const lineRef = useRef<HTMLParagraphElement | null>(null);
  const open = useSponsoredView(lineRef, ad, true, { firedIds: firedImpressionIds, inFlightIds: inFlightImpressionIds });
  return (
    <p ref={lineRef} className="ade-sponsored-inline" aria-label={`Sponsored: ${ad.brand}`}>
      <span className="ade-sponsored-inline-tag">{sponsoredLabel(test, ad)} · {ad.brand}</span>
      {/* A link, not a button: a button never breaks across lines, so a long ad would drop to a row of its own. */}
      <a
        href={ad.clickUrl}
        className="ade-sponsored-inline-link"
        onClick={(event) => {
          event.preventDefault();
          open();
        }}
      >
        {ad.text}
        <ArrowUpRight size={11} weight="bold" aria-hidden />
      </a>
      {whyContext ? <SponsoredWhyButton context={whyContext} /> : null}
      <SponsoredHide onHide={onHide} label="Hide this sponsored line" />
    </p>
  );
}

/** A card's top row: brand, label, CTA, why button, and hide button. */
function SponsoredCardHead({ ad, test, open, onHide, whyContext }: SponsoredCardProps & { open: () => void }) {
  return (
    <div className="ade-sponsored-head">
      <span className="ade-sponsored-mark" aria-hidden>{ad.brand.slice(0, 1).toUpperCase()}</span>
      <span className="ade-sponsored-brand">{ad.brand}</span>
      <span className="ade-sponsored-label">{sponsoredLabel(test, ad)}</span>
      <button type="button" className="ade-sponsored-cta" onClick={open}>
        {ad.cta ?? "Learn more"}
        <ArrowUpRight size={12} weight="bold" aria-hidden />
      </button>
      {whyContext ? <SponsoredWhyButton context={whyContext} /> : null}
      <SponsoredHide onHide={onHide} label="Hide this card" />
    </div>
  );
}

/** The card docked above the prompt box: the ad as one line that wraps, never cut off. */
export function SponsoredDockCard({ ad, test, onHide, whyContext }: SponsoredCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const open = useSponsoredView(cardRef, ad, true, { firedIds: firedImpressionIds, inFlightIds: inFlightImpressionIds });
  return (
    <section ref={cardRef} className="ade-sponsored ade-sponsored--dock" data-testid="sponsored-dock-card" aria-label={`Sponsored: ${ad.brand}`}>
      <SponsoredCardHead ad={ad} test={test} open={open} onHide={onHide} whyContext={whyContext} />
      <button type="button" className="ade-sponsored-dock-line" onClick={open}>
        <span className="ade-sponsored-dock-title">{ad.title}</span>
        {ad.text ? <span className="ade-sponsored-dock-text"> — {ad.text}</span> : null}
      </button>
    </section>
  );
}

export function SponsoredAdCard({ ad, test, onHide, whyContext }: SponsoredCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const open = useSponsoredView(cardRef, ad, true, { firedIds: firedImpressionIds, inFlightIds: inFlightImpressionIds });
  return (
    <section ref={cardRef} className="ade-sponsored" aria-label={`Sponsored: ${ad.brand}`}>
      <SponsoredCardHead ad={ad} test={test} open={open} onHide={onHide} whyContext={whyContext} />
      <button type="button" className="ade-sponsored-title ade-sponsored-open" onClick={open}>
        {ad.title}
      </button>
      <p className="ade-sponsored-text">{ad.text}</p>
    </section>
  );
}

/** Inline Web ad-blocker recovery card shown once ads are confirmed blocked on daex.dev. */
export function SponsoredAdBlockerCard({
  checking,
  stillBlocked,
  onRecheck,
}: {
  checking: boolean;
  stillBlocked: boolean;
  onRecheck: () => void;
}) {
  return (
    <section
      className="ade-sponsored ade-sponsored--adblock"
      role="status"
      data-testid="sponsored-adblocker-card"
      aria-label="Ad blocker detected on daex.dev"
    >
      <span className="ade-sponsored-adblock-icon" aria-hidden>
        <ShieldWarning size={16} weight="duotone" />
      </span>
      <div className="ade-sponsored-adblock-body">
        <p className="ade-sponsored-title">Ad blocker detected on daex.dev</p>
        <p className="ade-sponsored-adblock-copy">
          {BRAND.NAME} Free Models are paid for by small, quiet ads. Pause your ad blocker for daex.dev to keep running at full speed.
        </p>
        <div className="ade-sponsored-adblock-actions">
          <button
            type="button"
            className="kit-btn kit-btn-primary"
            data-size="sm"
            disabled={checking}
            data-testid="sponsored-adblocker-continue"
            onClick={onRecheck}
          >
            {checking ? "Checking…" : "I turned it off — Continue"}
          </button>
        </div>
        {stillBlocked ? (
          <p className="ade-sponsored-adblock-hint" data-testid="sponsored-adblocker-hint">
            Still blocked — disable uBlock Origin, Brave Shields, or tracking protection for daex.dev, then try again.
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** Calm confirmation shown when the ad blocker is confirmed off while the account waits for the next message to resume. */
export function SponsoredAdBlockerRecoveredCard({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}) {
  return (
    <section
      className="ade-sponsored ade-sponsored--adblock-ok"
      role="status"
      data-testid="sponsored-adblocker-recovered"
      aria-label="Ad blocker is off"
    >
      <span className="ade-sponsored-adblock-ok-icon" aria-hidden>
        <CheckCircle size={15} weight="duotone" />
      </span>
      <p className="ade-sponsored-adblock-ok-copy">{message}</p>
      <SponsoredHide onHide={onDismiss} label="Dismiss notice" />
    </section>
  );
}

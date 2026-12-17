import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ArrowRight, Gift, X } from "lucide-react";
import { BRAND } from "../../../desktop/src/shared/brand";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS } from "../lib/marketingAnalytics";
import {
  closePromoBar,
  decorateWebClientLinkWithPromo,
  forgetPromoCode,
  keepPromoCodeFrom,
  promoRewardOf,
  useKeptPromo,
  usePromoOffer,
} from "../lib/promoCode";
import { CLOUD_SIGNUP_HREF } from "./dx/ctas";
import { PromoCodeChip, PromoGiftTile } from "./PromoGift";

/** Link and card pages: they hand off to the app, or carry a friend's own invite. */
const QUIET_PATHS = /^\/(_og|open|pair|device|invite)(\/|$)/;

/**
 * The promo code an ad's link brought (`?code=`), at the bottom of every page
 * until it is closed: what it gives, when it arrives, and the sign-up that
 * carries it. Owns keeping the code and adding it to links into the web app.
 */
export function PromoCodeBar() {
  const { pathname } = useLocation();
  const promo = useKeptPromo();
  const [ended, setEnded] = useState<string | null>(null);
  const code = promo?.code ?? null;
  const offer = usePromoOffer(code);

  useEffect(() => {
    keepPromoCodeFrom(window.location.search);
    const decorate = (event: Event) => {
      if (event.target instanceof Element) decorateWebClientLinkWithPromo(event.target);
    };
    // A middle click and the link's own menu open it too.
    const events = ["click", "auxclick", "contextmenu"] as const;
    for (const name of events) document.addEventListener(name, decorate, { capture: true });
    return () => {
      for (const name of events) document.removeEventListener(name, decorate, { capture: true });
    };
  }, []);

  useEffect(() => {
    if (!code || offer?.state !== "closed") return;
    setEnded(code);
    forgetPromoCode(code);
  }, [code, offer]);

  if (QUIET_PATHS.test(pathname)) return null;
  const shell = "fixed inset-x-3 bottom-3 z-40 mx-auto flex w-fit max-w-[min(760px,calc(100vw-24px))] items-center gap-3 rounded-2xl border border-white/15 bg-[#14111f] py-2.5 pl-4 pr-2.5 text-white shadow-[0_24px_60px_-20px_rgba(20,17,31,0.6)]";
  const close = (onClick: () => void) => (
    <button type="button" aria-label="Close" onClick={onClick} className="focus-ring grid h-9 w-9 shrink-0 place-items-center rounded-full text-white/60 max-sm:-mt-1 max-sm:self-start transition-colors hover:bg-white/10 hover:text-white">
      <X className="h-4 w-4" aria-hidden />
    </button>
  );

  if (!promo && ended) {
    return (
      <aside role="status" className={shell}>
        <Gift className="h-5 w-5 shrink-0 text-[#c9b8ff]" aria-hidden />
        <p className="m-0 text-[14px] leading-snug">The code {ended} doesn't work any more. You can still sign up free.</p>
        {close(() => setEnded(null))}
      </aside>
    );
  }
  // Wait for the server's word, so the bar never promises credits and then takes them back.
  if (!promo || promo.closed || !offer || offer.state === "closed") return null;
  const reward = promoRewardOf(offer);
  return (
    <aside aria-label="Promo code" className={`${shell} max-sm:flex-wrap sm:gap-4 sm:py-3.5`}>
      <PromoGiftTile className="max-sm:hidden" />
      <div className="min-w-0 max-sm:flex-1">
        <p className="m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[17px] font-semibold leading-snug tracking-[-0.01em]">
          {reward?.title ?? `Your code adds free ${BRAND.CLOUD_NAME} credits`}
          <PromoCodeChip code={promo.code} />
        </p>
        {reward?.buys && <p className="m-0 mt-1 text-[13.5px] leading-snug text-white/90">{reward.buys}</p>}
        <p className="m-0 mt-0.5 text-[12.5px] leading-snug text-white/65">
          {reward?.when ?? `For new accounts. They arrive the first time you use ${BRAND.CLOUD_NAME}.`} {reward?.keeps ?? "They never expire."}
        </p>
      </div>
      <a
        href={CLOUD_SIGNUP_HREF}
        data-ade-analytics-cta={MARKETING_CTA_LABELS.CLOUD_SIGNUP}
        data-ade-analytics-position={MARKETING_CTA_POSITIONS.PROMO_BAR}
        className="focus-ring inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-full bg-[#6d4aff] px-5 text-[14px] font-semibold text-white transition-colors hover:bg-[#7d5dff] max-sm:order-last max-sm:w-full"
      >
        Sign up <ArrowRight className="h-3.5 w-3.5" aria-hidden />
      </a>
      {close(closePromoBar)}
    </aside>
  );
}

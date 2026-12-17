import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ArrowRight, Gift, X } from "lucide-react";
import { BRAND } from "../../../desktop/src/shared/brand";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS } from "../lib/marketingAnalytics";
import { SHOWN_CREDIT_MILLI, formatCount } from "../lib/cloudPricing";
import {
  closePromoBar,
  decorateWebClientLinkWithPromo,
  forgetPromoCode,
  keepPromoCodeFrom,
  lookUpPromo,
  useKeptPromo,
  type PromoLookup,
} from "../lib/promoCode";
import { CLOUD_SIGNUP_HREF } from "./dx/ctas";
import { CopyButton } from "./CopyButton";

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
  const [lookup, setLookup] = useState<{ code: string; result: PromoLookup } | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const code = promo?.code ?? null;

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
    if (!code) return;
    const controller = new AbortController();
    void lookUpPromo(code, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.state === "closed") {
        setEnded(code);
        forgetPromoCode(code);
      } else {
        setLookup({ code, result });
      }
    });
    return () => controller.abort();
  }, [code]);

  if (QUIET_PATHS.test(pathname)) return null;
  const shell = "fixed inset-x-3 bottom-3 z-40 mx-auto flex w-fit max-w-[min(640px,calc(100vw-24px))] items-center gap-3 rounded-2xl border border-white/15 bg-[#14111f] py-2.5 pl-4 pr-2.5 text-white shadow-[0_24px_60px_-20px_rgba(20,17,31,0.6)]";
  const close = (onClick: () => void) => (
    <button type="button" aria-label="Close" onClick={onClick} className="focus-ring grid h-9 w-9 shrink-0 place-items-center rounded-full text-white/60 transition-colors hover:bg-white/10 hover:text-white">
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
  if (!promo || promo.closed || lookup?.code !== promo.code) return null;
  const { result } = lookup;
  const credits = result.state === "open" ? `${formatCount(Math.round(result.milli / SHOWN_CREDIT_MILLI))} free ${BRAND.CLOUD_NAME} credits` : `Free ${BRAND.CLOUD_NAME} credits`;
  return (
    <aside aria-label="Promo code" className={shell}>
      <Gift className="hidden h-5 w-5 shrink-0 text-[#c9b8ff] sm:block" aria-hidden />
      <div className="min-w-0">
        <p className="m-0 flex flex-wrap items-center gap-x-2 text-[14px] font-semibold leading-snug">
          {credits}
          <span className="inline-flex items-center font-mono text-[13px] font-medium text-[#c9b8ff]">
            {promo.code}
            <CopyButton value={promo.code} compact label="Copy the promo code" className="ml-1 h-6 border-0 bg-transparent px-1.5 text-white/60 hover:bg-white/10 hover:text-white [&_svg]:h-3.5 [&_svg]:w-3.5" />
          </span>
        </p>
        <p className="m-0 text-[12.5px] leading-snug text-white/70">
          For new accounts. They arrive when you first use {BRAND.CLOUD_NAME}, and they never expire.
        </p>
      </div>
      <a
        href={CLOUD_SIGNUP_HREF}
        data-ade-analytics-cta={MARKETING_CTA_LABELS.CLOUD_SIGNUP}
        data-ade-analytics-position={MARKETING_CTA_POSITIONS.PROMO_BAR}
        className="focus-ring inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[#6d4aff] px-4 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#7d5dff]"
      >
        Sign up <ArrowRight className="h-3.5 w-3.5" aria-hidden />
      </a>
      {close(closePromoBar)}
    </aside>
  );
}

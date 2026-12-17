import { Gift } from "lucide-react";
import { PROMO_KEEPS, promoRewardWords, type PromoOffer } from "../../../desktop/src/shared/promoReward";
import { usePromoOffer } from "../lib/promoCode";
import { CopyButton } from "./CopyButton";

/** The code as a coupon stub, with its copy button. */
function PromoCodeChip({ code }: { code: string }) {
  return (
    <span className="inline-flex min-w-0 items-center rounded-md border border-dashed border-[#c9b8ff]/60 pl-2 font-mono text-[12.5px] font-semibold tracking-normal text-[#c9b8ff]">
      <span className="truncate">{code}</span>
      <CopyButton value={code} compact label="Copy the promo code" className="h-6 border-0 bg-transparent px-1.5 text-white/60 hover:bg-white/10 hover:text-white [&_svg]:h-3.5 [&_svg]:w-3.5" />
    </span>
  );
}

/**
 * A promo code's reward on the site's dark panels, as the apps show it: the
 * gift, the amount with its code, and one muted line.
 */
export function PromoGift({ code, offer }: { code: string; offer: PromoOffer }) {
  const { title, when } = promoRewardWords(offer.state === "open" ? offer.credits : null);
  return (
    <div className="flex min-w-0 items-center gap-3.5" title={PROMO_KEEPS}>
      <span className="grid h-11 w-11 shrink-0 max-[359px]:hidden place-items-center rounded-xl bg-[#c9b8ff]/15 text-[#c9b8ff]">
        <Gift className="h-[22px] w-[22px]" aria-hidden />
      </span>
      <div className="min-w-0">
        <p className="m-0 flex items-center gap-2.5 whitespace-nowrap text-[18px] max-[359px]:text-[16px] font-bold leading-tight tracking-[-0.015em] text-white">
          {title}
          <PromoCodeChip code={code} />
        </p>
        <p className="m-0 mt-1 text-[13px] leading-snug text-white/65">{when}</p>
      </div>
    </div>
  );
}

/** The kept code in the download dialog, while it can be used. */
export function PromoGiftNote({ code }: { code: string }) {
  const offer = usePromoOffer(code);
  if (!offer || offer.state === "closed") return null;
  return (
    <section className="mt-5 rounded-xl border border-[#c9b8ff]/35 bg-[#c9b8ff]/10 p-3.5">
      <PromoGift code={code} offer={offer} />
    </section>
  );
}

import { Gift } from "lucide-react";
import { promoRewardOf, usePromoOffer } from "../lib/promoCode";
import { CopyButton } from "./CopyButton";

/** The site's dark-panel gift: the accent tile beside a promo code's reward. */
export function PromoGiftTile({ className = "" }: { className?: string }) {
  return (
    <span className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-[#c9b8ff]/15 text-[#c9b8ff] ${className}`}>
      <Gift className="h-[22px] w-[22px]" aria-hidden />
    </span>
  );
}

/** The code as a coupon stub, with its copy button. */
export function PromoCodeChip({ code }: { code: string }) {
  return (
    <span className="inline-flex items-center rounded-md border border-dashed border-[#c9b8ff]/60 pl-2 font-mono text-[12.5px] font-semibold tracking-normal text-[#c9b8ff]">
      {code}
      <CopyButton value={code} compact label="Copy the promo code" className="h-6 border-0 bg-transparent px-1.5 text-white/60 hover:bg-white/10 hover:text-white [&_svg]:h-3.5 [&_svg]:w-3.5" />
    </span>
  );
}

/** The kept code in the download dialog: its reward, and how it gets to the new account. */
export function PromoGiftNote({ code }: { code: string }) {
  const reward = promoRewardOf(usePromoOffer(code));
  return (
    <section className="mt-5 flex items-start gap-3.5 rounded-xl border border-[#c9b8ff]/35 bg-[#c9b8ff]/10 p-3.5 text-[13px] leading-relaxed text-white/70">
      <PromoGiftTile />
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[15px] font-semibold leading-snug text-white">
          {reward?.title ?? "Your promo code"}
          <PromoCodeChip code={code} />
        </p>
        {reward?.buys && <p className="mt-1 text-white/90">{reward.buys}</p>}
        {reward && <p>{reward.when} {reward.keeps}</p>}
        <p>It comes along when you make your account in this browser. Anywhere else, type it on the sign-in screen.</p>
      </div>
    </section>
  );
}

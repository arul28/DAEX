import { useEffect, useState } from "react";
import type { PromoOffer } from "../../shared/promoReward";

/** A pause in typing before a code is looked up. */
const SETTLE_MS = 450;

/** What a promo code gives a new account (`account.promoOffer`), or null while it is looked up or with no code. */
export function usePromoOffer(code: string | null): PromoOffer | null {
  const [answer, setAnswer] = useState<{ code: string; offer: PromoOffer } | null>(null);
  useEffect(() => {
    if (!code) return;
    let current = true;
    const timer = window.setTimeout(() => {
      const lookUp = window.ade?.account?.promoOffer;
      void Promise.resolve(typeof lookUp === "function" ? lookUp(code) : null)
        .catch(() => null)
        .then((offer) => {
          if (current) setAnswer({ code, offer: offer ?? { state: "unavailable" } });
        });
    }, SETTLE_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [code]);
  return answer && answer.code === code ? answer.offer : null;
}
